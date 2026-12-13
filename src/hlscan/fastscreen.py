"""A cheap first pass: one request per wallet.

Pulling 90 days of fills for every leaderboard row is far too slow to scan a
few hundred wallets. But the Hyperliquid `userFills` endpoint returns the most
recent 2000 fills of a wallet in a single request, and that is enough to
answer the two questions that decide whether a wallet is worth a full pull:

* How many fills does it make per day? A high frequency wallet burns through
  2000 fills in hours, and a slow wallet takes months to do the same. The
  span of the returned window divided by its length gives the rate.
* What does it trade? The coin mix says whether this is a perp book at all.

Coins that are not mainstream perps are dropped here, because the research
brief excludes meme coins and prediction markets.

The result is a triage list. Wallets that survive it get the expensive
treatment in `pipeline.analyse_address`.
"""

from __future__ import annotations

import math
import statistics
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from typing import Any

from .api import HyperliquidAPI
from .orders import group_orders

__all__ = ["FastScreen", "fast_screen", "fast_screen_many", "MEME_COINS"]

#: Coins excluded from the research target. The brief covers mainstream perps
#: and spot swing trading, and explicitly excludes meme coins and prediction
#: markets. This list is deliberately conservative: it names coins that are
#: recognisably memes rather than anything merely volatile.
MEME_COINS: frozenset[str] = frozenset(
    {
        "FARTCOIN",
        "MON",
        "POPCAT",
        "MOG",
        "BRETT",
        "SPX6900",
        "MOGETH",
        "PNUT",
        "WIF",
        "DOGE",
        "SHIB",
        "PEPE",
        "BONK",
        "FLOKI",
        "MEW",
        "BOME",
        "CHILLGUY",
        "GIGA",
        "TURBO",
        "MOODENG",
        "SBR",
        "COMBO",
        "LUCE",
        "PNUT",
        "SIGMA",
        "TRUMP",
        "MELANIA",
        "ANIME",
        "GOAT",
        "PENGU",
        "ALCH",
        "AUDIO",
        "SUGAR",
        "SHOUSE",
        "TEST",
        "HYPE",
        "PUMP",
        "MOODENG",
    }
)

#: Coins that are not perps at all, e.g. spot pairs.
_NON_PERP_MARKERS = ("/", ":", "@")


@dataclass(frozen=True, slots=True)
class FastScreen:
    """What one request per wallet revealed."""

    address: str
    fills: int
    #: Span of the returned window in hours.
    span_hours: float
    #: Fills per day over that span.
    fills_per_day: float
    #: Distinct coins traded in the window.
    coins: tuple[str, ...]
    #: Coins that were dropped because they are out of scope.
    excluded_coins: tuple[str, ...]
    #: Median gap between consecutive fills, in seconds.
    median_gap_seconds: float
    #: Number of distinct hours of day the wallet trades in.
    active_hours: int
    #: Seconds between the first and last fill of each hour-of-day bucket.
    hour_entropy: float
    #: Days since the wallet's most recent fill in the window.
    days_since_last_fill: float
    #: Days spanned by the returned window.
    days_spanned: float
    #: Coefficient of variation of the fill notional.
    size_cv: float
    #: Notional traded in the window.
    notional: float
    #: Orders the wallet placed in the window, recovered from the fills.
    orders: int = 0
    #: Orders per day over the span of the window.
    orders_per_day: float = 0.0
    #: Median gap between consecutive orders, in seconds.
    median_order_gap_seconds: float = 0.0
    error: str | None = None

    @property
    def ok(self) -> bool:
        return self.error is None and self.fills > 0

    def as_dict(self) -> dict[str, Any]:
        return {
            "address": self.address,
            "fills": self.fills,
            "span_hours": self.span_hours,
            "fills_per_day": self.fills_per_day,
            "coins": list(self.coins),
            "excluded_coins": list(self.excluded_coins),
            "median_gap_seconds": self.median_gap_seconds,
            "active_hours": self.active_hours,
            "hour_entropy": self.hour_entropy,
            "days_since_last_fill": self.days_since_last_fill,
            "days_spanned": self.days_spanned,
            "size_cv": self.size_cv,
            "notional": self.notional,
            "orders": self.orders,
            "orders_per_day": self.orders_per_day,
            "median_order_gap_seconds": self.median_order_gap_seconds,
            "error": self.error,
        }


def _is_out_of_scope(coin: str) -> bool:
    if coin in MEME_COINS:
        return True
    # Spot pairs and HIP-3 style venues are not the mainstream perp book the
    # brief targets. `xyz:NVDA` style symbols are kept, they are equities.
    return any(marker in coin for marker in _NON_PERP_MARKERS if marker != ":")


def _hour_entropy(timestamps: list[int]) -> float:
    """Shannon entropy of the hour-of-day distribution, in bits."""
    if not timestamps:
        return 0.0
    counts: dict[int, int] = {}
    for ts in timestamps:
        hour = int(time.gmtime(ts / 1000).tm_hour)
        counts[hour] = counts.get(hour, 0) + 1
    total = sum(counts.values())
    entropy = 0.0
    for count in counts.values():
        p = count / total
        entropy -= p * math.log2(p)
    return entropy


def fast_screen(api: HyperliquidAPI, address: str) -> FastScreen:
    """One `userFills` request for `address`, then a fingerprint of the window."""
    try:
        raw = api.info({"type": "userFills", "user": address})
    except Exception as exc:
        return FastScreen(
            address=address,
            fills=0,
            span_hours=0.0,
            fills_per_day=0.0,
            coins=(),
            excluded_coins=(),
            median_gap_seconds=0.0,
            active_hours=0,
            hour_entropy=0.0,
            days_since_last_fill=0.0,
            days_spanned=0.0,
            size_cv=0.0,
            notional=0.0,
            error=str(exc),
        )

    if not raw:
        return FastScreen(
            address=address,
            fills=0,
            span_hours=0.0,
            fills_per_day=0.0,
            coins=(),
            excluded_coins=(),
            median_gap_seconds=0.0,
            active_hours=0,
            hour_entropy=0.0,
            days_since_last_fill=0.0,
            days_spanned=0.0,
            size_cv=0.0,
            notional=0.0,
        )

    rows = sorted(raw, key=lambda item: int(item["time"]))
    orders = group_orders([HyperliquidAPI._to_fill(item) for item in rows])
    order_times = [order.time for order in orders]
    order_gaps = [
        (order_times[i] - order_times[i - 1]) / 1000.0 for i in range(1, len(order_times))
    ]
    timestamps = [int(item["time"]) for item in rows]
    span_seconds = (timestamps[-1] - timestamps[0]) / 1000.0
    span_hours = span_seconds / 3600.0
    # A wallet whose whole window fits in one hour has a rate of at least that
    # many fills per day, so guard the divisor.
    fills_per_day = len(rows) / max(span_hours / 24.0, 1e-6)
    orders_per_day = len(orders) / max(span_hours / 24.0, 1e-6)

    coins: list[str] = []
    excluded: list[str] = []
    notional = 0.0
    sizes: list[float] = []
    for item in rows:
        coin = str(item.get("coin", ""))
        size = float(item.get("sz", 0.0) or 0.0)
        px = float(item.get("px", 0.0) or 0.0)
        if _is_out_of_scope(coin):
            if coin not in excluded:
                excluded.append(coin)
            continue
        if coin not in coins:
            coins.append(coin)
        notional += size * px
        sizes.append(size * px)

    gaps = [
        (timestamps[i] - timestamps[i - 1]) / 1000.0 for i in range(1, len(timestamps))
    ]
    median_gap = statistics.median(gaps) if gaps else 0.0
    mean_size = statistics.fmean(sizes) if sizes else 0.0
    std_size = statistics.pstdev(sizes) if len(sizes) > 1 else 0.0
    size_cv = (std_size / mean_size) if mean_size else 0.0
    active_hours = len({int(time.gmtime(ts / 1000).tm_hour) for ts in timestamps})
    now_ms = time.time() * 1000.0
    days_since_last_fill = (now_ms - timestamps[-1]) / 86_400_000.0
    days_spanned = span_hours / 24.0

    return FastScreen(
        address=address,
        fills=len(rows),
        span_hours=span_hours,
        fills_per_day=fills_per_day,
        coins=tuple(coins),
        excluded_coins=tuple(excluded),
        median_gap_seconds=median_gap,
        active_hours=active_hours,
        hour_entropy=_hour_entropy(timestamps),
        days_since_last_fill=days_since_last_fill,
        days_spanned=days_spanned,
        size_cv=size_cv,
        notional=notional,
        orders=len(orders),
        orders_per_day=orders_per_day,
        median_order_gap_seconds=statistics.median(order_gaps) if order_gaps else 0.0,
    )


def fast_screen_many(
    api: HyperliquidAPI,
    addresses: list[str],
    *,
    workers: int = 4,
    progress: bool = True,
) -> list[FastScreen]:
    """Screen many wallets, a few requests at a time."""
    results: list[FastScreen] = []
    total = len(addresses)
    with ThreadPoolExecutor(max_workers=workers) as pool:
        for index, result in enumerate(pool.map(lambda a: fast_screen(api, a), addresses), start=1):
            results.append(result)
            if progress and (index % 20 == 0 or index == total):
                print(f"  fast screen {index}/{total}", flush=True)
    return results
