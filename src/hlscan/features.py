"""Behavioural fingerprint of one Hyperliquid wallet.

This module turns a wallet's fills, reconstructed trades and funding history
into the numeric feature set that separates a systematic machine strategy from
a human trading by hand, and that separates trading PnL from funding carry.

Design rules that hold for every function in this file:

* **Nothing raises.** Empty input, malformed funding records and degenerate
  distributions all produce numbers, never exceptions.
* **Nothing is NaN or infinite.** Every feature survives a parquet round trip,
  so the profit factor uses the finite sentinel `PROFIT_FACTOR_SENTINEL`
  (1e9) instead of `inf`.
* **No hidden coupling.** This module takes `trades` and `fills` as separate
  inputs; it never imports the lifecycle reconstruction, so the two stages can
  be developed and tested independently.

Conventions worth knowing when reading the numbers:

* All timestamps are epoch milliseconds, all times of day are UTC.
* "Coefficient of variation" always uses the *population* standard deviation
  (numpy default, `ddof=0`), so a single observation yields 0.0 rather than
  NaN.
* The equity curve used for the drawdown starts at 0.0, i.e. the drawdown of a
  losing first trade is counted against the flat start.
"""

from __future__ import annotations

import math
from collections import defaultdict
from collections.abc import Mapping, Sequence
from datetime import datetime, timezone
from statistics import fmean, median, pstdev
from typing import Any

import numpy as np

from .orders import Order, group_orders
from .types import Episode, FeatureSet, Fill, Trade

__all__ = ["PROFIT_FACTOR_SENTINEL", "compute_features"]

#: Value reported for `profit_factor` when a wallet has no losing trades.
#: A finite number keeps the column parquet-safe; `inf` does not.
PROFIT_FACTOR_SENTINEL = 1e9

_MS_PER_DAY = 86_400_000.0

#: Bar-close grid used by `bar_close_ratio`. The 60-minute boundary is a
#: multiple of the 15-minute one, so it is covered by the same test.
_BAR_15M_MS = 900_000
_BAR_CLOSE_WINDOW_MS = 3_000

#: Maximum entropy of the 24 hour-of-day bins, used to normalise the entropy.
_MAX_HOUR_ENTROPY = math.log2(24.0)

#: Order-rate tiers, measured on orders per day. A fill count says how the
#: book was matched, not how often the wallet acted.
FREQ_TIER_UHFT_ORDERS_PER_DAY = 100_000.0
FREQ_TIER_UHFT_MIN_ORDERS = 100
FREQ_TIER_UHFT_MEDIAN_GAP_SECONDS = 0.8
FREQ_TIER_HFT_ORDERS_PER_DAY = 2_000.0
FREQ_TIER_MFT_ORDERS_PER_DAY = 20.0
FREQ_TIER_MFT_ORDERS_PER_DAY_WITH_HOLD = 12.0
FREQ_TIER_MFT_MAX_HOLD_HOURS = 24.0

#: Orders needed before the dispersion of the gaps between them carries any
#: spread at all.
MIN_ORDERS_FOR_INTERVAL_CV = 3
#: Orders needed before the dispersion of the notionals carries any spread.
MIN_ORDERS_FOR_NOTIONAL_CV = 2


# ----------------------------------------------------------------------
# small numeric helpers
# ----------------------------------------------------------------------


def _finite(value: float) -> float:
    """Coerce a float to a finite number; NaN and infinities become 0.0."""
    try:
        out = float(value)
    except (TypeError, ValueError):
        return 0.0
    if math.isnan(out) or math.isinf(out):
        return 0.0
    return out


def _coefficient_of_variation(values: Sequence[float]) -> float:
    """std / |mean| using the population standard deviation."""
    if not len(values):
        return 0.0
    array = np.asarray(values, dtype=float)
    mean = float(array.mean())
    denominator = abs(mean)
    if denominator == 0.0:
        return 0.0
    return _finite(float(array.std(ddof=0)) / denominator)


def _percentile(values: Sequence[float], q: float) -> float:
    """Linear-interpolated percentile; 0.0 for an empty sample."""
    if not len(values):
        return 0.0
    return _finite(float(np.percentile(np.asarray(values, dtype=float), q)))


def _utc_day(timestamp_ms: int) -> int:
    """Ordinal of the UTC calendar day containing the timestamp."""
    moment = datetime.fromtimestamp(timestamp_ms // 1000, tz=timezone.utc)
    return moment.toordinal()


def _utc_hour(timestamp_ms: int) -> int:
    """UTC hour of day (0..23) containing the timestamp."""
    moment = datetime.fromtimestamp(timestamp_ms // 1000, tz=timezone.utc)
    return moment.hour


# ----------------------------------------------------------------------
# order statistics
# ----------------------------------------------------------------------


def _order_gaps_seconds(orders: Sequence[Order]) -> list[float]:
    """Gaps between consecutive orders, in seconds."""
    return [
        (later.time - earlier.time) / 1000.0
        for earlier, later in zip(orders, orders[1:])
    ]


def _cv_or_none(values: Sequence[float]) -> float | None:
    """Population coefficient of variation, or None when it is undefined.

    A zero mean leaves the ratio undefined, and an undefined ratio is an
    absence rather than a measurement of zero dispersion.
    """
    if not len(values):
        return None
    mean = fmean(values)
    if mean == 0.0:
        return None
    return _finite(pstdev(values) / abs(mean))


def _freq_tier(
    orders_per_day: float,
    n_orders: int,
    gaps_seconds: Sequence[float],
    median_hold_hours: float | None,
) -> str:
    """The order-frequency tier of a wallet that placed at least one order."""
    if orders_per_day >= FREQ_TIER_UHFT_ORDERS_PER_DAY:
        return "UHFT"
    if (
        n_orders >= FREQ_TIER_UHFT_MIN_ORDERS
        and gaps_seconds
        and median(gaps_seconds) < FREQ_TIER_UHFT_MEDIAN_GAP_SECONDS
    ):
        return "UHFT"
    if orders_per_day >= FREQ_TIER_HFT_ORDERS_PER_DAY:
        return "HFT"
    if orders_per_day >= FREQ_TIER_MFT_ORDERS_PER_DAY:
        return "MFT"
    if (
        median_hold_hours is not None
        and orders_per_day >= FREQ_TIER_MFT_ORDERS_PER_DAY_WITH_HOLD
        and median_hold_hours <= FREQ_TIER_MFT_MAX_HOLD_HOURS
    ):
        return "MFT"
    return "LFT"


# ----------------------------------------------------------------------
# fill bookkeeping
# ----------------------------------------------------------------------


def _fills_by_coin(fills: Sequence[Fill]) -> dict[str, list[Fill]]:
    """Group fills per coin, each group in ascending time order.

    The sort is stable, so fills that share a millisecond keep the relative
    order the caller established. Callers that read the API directly should
    apply the documented `(time, -api_index)` rule first.
    """
    grouped: dict[str, list[Fill]] = defaultdict(list)
    for fill in fills:
        grouped[fill.coin].append(fill)
    out: dict[str, list[Fill]] = {}
    for coin, coin_fills in grouped.items():
        coin_fills.sort(key=lambda fill: fill.time)
        out[coin] = coin_fills
    return out


def _fills_by_tid(fills: Sequence[Fill]) -> dict[int, Fill]:
    """Index the fills by the API's own id, which is unique per wallet.

    A repeated id is a data error; the first fill wins, so the index never
    points at an arbitrary copy of a fill.
    """
    index: dict[int, Fill] = {}
    for fill in fills:
        index.setdefault(fill.tid, fill)
    return index


def _funding_usdc(record: Mapping[str, Any]) -> float:
    """Signed USDC of one `userFunding` row; 0.0 when the row is unusable."""
    if not isinstance(record, Mapping):
        return 0.0
    delta = record.get("delta")
    if not isinstance(delta, Mapping):
        return 0.0
    try:
        return float(delta.get("usdc", 0.0))
    except (TypeError, ValueError):
        return 0.0


# ----------------------------------------------------------------------
# individual statistics
# ----------------------------------------------------------------------


def _hour_entropy(trades: Sequence[Trade]) -> float:
    """Normalised Shannon entropy of the UTC hour-of-day of trade openings.

    1.0 means openings spread perfectly evenly over the 24 hours of the day,
    0.0 means every trade opened in the same hour.
    """
    if not trades:
        return 0.0
    counts = np.zeros(24, dtype=float)
    for trade in trades:
        counts[_utc_hour(trade.open_time)] += 1.0
    total = counts.sum()
    if total <= 0:
        return 0.0
    probabilities = counts[counts > 0] / total
    entropy = float(-(probabilities * np.log2(probabilities)).sum())
    return _finite(entropy / _MAX_HOUR_ENTROPY)


def _excess_kurtosis(values: Sequence[float]) -> float:
    """Fisher (excess) sample kurtosis of the per-trade PnL distribution.

    Uses the biased central moments plus the small-sample correction of the
    standard unbiased estimator. Fewer than four observations carry no
    information about the tails, so the result is 0.0.
    """
    n = len(values)
    if n < 4:
        return 0.0
    array = np.asarray(values, dtype=float)
    deviation = array - array.mean()
    m2 = float(np.mean(deviation**2))
    if m2 <= 0.0:
        return 0.0
    m4 = float(np.mean(deviation**4))
    g2 = m4 / (m2 * m2) - 3.0
    corrected = ((n + 1.0) * g2 + 6.0) * (n - 1.0) / ((n - 2.0) * (n - 3.0))
    return _finite(corrected)


def _bar_close_ratio(fills: Sequence[Fill]) -> float:
    """Share of fills landing within 3 seconds after a bar close.

    A bar close is a multiple of 15 minutes since the epoch, so a fill
    qualifies when `t % 900000 < 3000`. The hourly close is a multiple of the
    15-minute one and is therefore covered by the same test.

    The window is *after* the boundary only, so a uniform arrival process
    lands in it with probability 3/900 = 0.33 %.
    """
    if not fills:
        return 0.0
    hits = 0
    for fill in fills:
        if fill.time % _BAR_15M_MS < _BAR_CLOSE_WINDOW_MS:
            hits += 1
    return hits / len(fills)


def _grid_spacing_cv(
    trades: Sequence[Trade],
    fills_by_tid: Mapping[int, Fill],
) -> float:
    """Mean over trades of the CV of the price step ratios of adding fills.

    A grid or DCA bot adds at even price intervals, which drives the ratio
    spread (and therefore this number) towards zero.

    The ladder of a trade is built from the fills the trade OWNS, never from
    a time window. The previous trade's closing fill can share the
    millisecond of this trade's opening fill, and a `Close Short` fill has a
    positive delta, so a window hands a neighbouring trade's exit to this
    trade's ladder and changes the feature.
    """
    per_trade: list[float] = []
    for trade in trades:
        prices: list[float] = []
        for tid in trade.fill_tids:
            fill = fills_by_tid.get(tid)
            if fill is None:
                continue
            if trade.side == "long":
                if fill.delta > 0.0:
                    prices.append(fill.px)
            elif fill.delta < 0.0:
                prices.append(fill.px)
        if len(prices) < 2:
            continue
        ratios = [
            prices[index + 1] / prices[index]
            for index in range(len(prices) - 1)
            if prices[index] > 0.0 and prices[index + 1] > 0.0
        ]
        if not ratios:
            continue
        per_trade.append(_coefficient_of_variation(ratios))
    if not per_trade:
        return 0.0
    return _finite(float(np.mean(per_trade)))


def _fill_interval_cv(grouped: dict[str, list[Fill]]) -> float:
    """Mean over coins of the CV of the gaps between consecutive fills.

    Low values mean metronomic, machine-paced execution. Coins with a single
    gap carry no dispersion information and are left out of the average.
    """
    total_gaps = 0
    per_coin: list[float] = []
    for coin_fills in grouped.values():
        times = [fill.time for fill in coin_fills]
        gaps = [later - earlier for earlier, later in zip(times, times[1:])]
        total_gaps += len(gaps)
        if len(gaps) >= 2:
            per_coin.append(_coefficient_of_variation(gaps))
    if total_gaps < 3 or not per_coin:
        return 0.0
    return _finite(float(np.mean(per_coin)))


def _coin_concentration(fills: Sequence[Fill]) -> float:
    """Herfindahl index of the gross traded notional per coin (0..1)."""
    notional: dict[str, float] = defaultdict(float)
    for fill in fills:
        notional[fill.coin] += fill.px * fill.sz
    total = sum(notional.values())
    if total <= 0.0:
        return 0.0
    return _finite(sum((value / total) ** 2 for value in notional.values()))


def _max_drawdown(ordered_trades: Sequence[Trade]) -> float:
    """Largest peak-to-trough fall of the cumulative net PnL, as a positive number."""
    if not ordered_trades:
        return 0.0
    equity = np.cumsum([trade.net_pnl for trade in ordered_trades], dtype=float)
    running_peak = np.maximum.accumulate(np.concatenate(([0.0], equity)))[1:]
    drawdown = float(np.max(running_peak - equity)) if equity.size else 0.0
    return max(0.0, _finite(drawdown))


def _equity_max_drawdown(fills: Sequence[Fill]) -> float:
    """The deepest peak-to-trough fall of the realised PnL curve.

    The curve is the running sum of what the exchange booked on every fill,
    less the fee of that fill, in the order the fills happened. It is the
    wallet's realised money over the window, so the fall between two peaks
    is the drawdown a holder of the account would have experienced.

    Reading the drawdown from the closed round trips alone misses every
    wallet that holds its positions past the end of the window, and reports
    no drawdown at all for it, which reads as a clean equity curve.
    """
    if not fills:
        return 0.0
    ordered = sorted(fills, key=lambda fill: (fill.time, fill.tid))
    curve = np.cumsum(
        [fill.closed_pnl + fill.fee for fill in ordered], dtype=float
    )
    running_peak = np.maximum.accumulate(np.concatenate(([0.0], curve)))[1:]
    drawdown = float(np.max(running_peak - curve)) if curve.size else 0.0
    return max(0.0, _finite(drawdown))


def _max_consecutive_losses(ordered_trades: Sequence[Trade]) -> int:
    """Longest run of back-to-back losing trades in close order."""
    streak = 0
    longest = 0
    for trade in ordered_trades:
        if trade.net_pnl < 0.0:
            streak += 1
            longest = max(longest, streak)
        else:
            streak = 0
    return longest


# ----------------------------------------------------------------------
# public API
# ----------------------------------------------------------------------


def compute_features(
    address: str,
    fills: Sequence[Fill],
    trades: Sequence[Trade],
    funding: Sequence[Mapping[str, Any]] = (),
    open_pnl: float = 0.0,
    open_fees: float = 0.0,
    n_episodes: int = 0,
    episodes: Sequence[Episode] = (),
    window_end: int | None = None,
) -> FeatureSet:
    """Compute the behavioural fingerprint of one wallet.

    Args:
        address: The wallet address the features belong to.
        fills: Every fill of the wallet, in any order.
        trades: The closed round trips reconstructed from those fills.
        funding: Raw `userFunding` rows. Each row looks like
            `{"time": ms, "delta": {"type": "funding", "coin": str,
            "usdc": float, "szi": float, "fundingRate": float}}`.
            `delta.usdc` is signed: positive means the wallet was paid
            funding, negative means it paid.
        open_pnl: PnL the exchange booked on the episodes that were still
            open at the end of the window. A partial close books PnL at once,
            so this money is realised even though the round trip did not
            close. It is part of the wallet's result and is added to the
            closed trades to form the totals.
        open_fees: The fees of those still-open episodes.

    Returns:
        A `FeatureSet` where every number is finite. Empty input yields an
        all-zero set.

    The headline `net_pnl` is the TRADING result: the booked PnL of the
    closed round trips plus the booked PnL of the episodes still open at the
    window edge, less the fees. It reconciles with the exchange's own sum of
    `closedPnl` plus fees over the fills. Funding is a different economic
    component and is never folded into it; `net_pnl_including_funding` is
    the trading result plus the funding paid or received.
    """
    fills = list(fills)
    trades = list(trades)

    orders = group_orders(fills)
    n_orders = len(orders)
    order_gaps = _order_gaps_seconds(orders)

    # ---- activity ----------------------------------------------------
    n_fills = len(fills)
    n_trades = len(trades)

    # ---- episodes: the unit that a long-horizon book can be measured in --
    # A wallet that holds one position for weeks completes no round trip
    # inside a window, so measuring only the closed trades leaves the
    # holding behaviour unmeasured for exactly the books this research
    # targets. An episode is one position's life, closed or not, and its
    # booked PnL is real either way.
    episodes = list(episodes)
    n_episodes = len(episodes)
    closed_episodes = [ep for ep in episodes if not ep.is_open]
    open_episodes = [ep for ep in episodes if ep.is_open]

    # The holding period of a closed episode is exact. The holding period
    # of an episode still open is only known as a lower bound: it has been
    # held at least until the data ended. Both are floors, so the minimum
    # across them is a conservative answer to "how briefly does this
    # wallet ever hold a position".
    episode_hold_hours: list[float] = []
    for episode in episodes:
        hold = episode.hold_seconds
        if hold is not None:
            episode_hold_hours.append(hold / 3600.0)
        elif window_end is not None and window_end > episode.open_time:
            episode_hold_hours.append((window_end - episode.open_time) / 3_600_000.0)
    median_episode_hold_hours = _percentile(episode_hold_hours, 50)
    min_episode_hold_hours = min(episode_hold_hours) if episode_hold_hours else 0.0
    max_episode_hold_hours = max(episode_hold_hours) if episode_hold_hours else 0.0
    closed_hold_hours = [
        episode.hold_seconds / 3600.0
        for episode in episodes
        if episode.hold_seconds is not None
    ]
    max_closed_episode_hold_hours = max(closed_hold_hours) if closed_hold_hours else 0.0

    # An open episode has already realised its booked PnL, so its sign says
    # whether that position is in profit. Counting it makes the win rate
    # and the profit factor measurable for a book that never closes.
    episode_pnls = [episode.net_pnl for episode in episodes]
    episode_wins = sum(1 for pnl in episode_pnls if pnl > 0.0)
    episode_win_rate = episode_wins / n_episodes if n_episodes else 0.0
    episode_gross_win = sum(pnl for pnl in episode_pnls if pnl > 0.0)
    episode_gross_loss = sum(abs(pnl) for pnl in episode_pnls if pnl < 0.0)
    if episode_gross_loss > 0.0:
        episode_profit_factor = _finite(episode_gross_win / episode_gross_loss)
    elif episode_gross_win > 0.0:
        episode_profit_factor = PROFIT_FACTOR_SENTINEL
    else:
        episode_profit_factor = 0.0
    episode_size_cv = _coefficient_of_variation([episode.max_size for episode in episodes])

    # A coin counts when the wallet actually held a position in it: either a
    # round trip was reconstructed for it, or one of its fills moved a
    # position (including a position still open at the end of the window).
    coins = {trade.coin for trade in trades if abs(trade.size) > 0.0}
    coins |= {fill.coin for fill in fills if fill.delta != 0.0}
    n_coins = len(coins)

    # The active days are the days the wallet actually traded, which is the
    # days of its fills. Counting only the days a round trip opened would
    # ignore the days the wallet scaled in and out of an existing position,
    # and would inflate the per-day rates of a wallet with few round trips.
    active_days = len({_utc_day(fill.time) for fill in fills})
    if not active_days:
        active_days = len({_utc_day(trade.open_time) for trade in trades})

    if n_trades >= 2:
        first_open = min(trade.open_time for trade in trades)
        last_close = max(trade.close_time for trade in trades)
        span_days = _finite((last_close - first_open) / _MS_PER_DAY)
    else:
        # A single round trip spans no window; the hold time is reported
        # separately as `median_hold_hours`.
        span_days = 0.0

    trades_per_active_day = n_trades / active_days if active_days else 0.0
    fills_per_active_day = n_fills / active_days if active_days else 0.0

    # ---- holding behaviour -------------------------------------------
    hold_hours = [trade.hold_seconds / 3600.0 for trade in trades]
    median_hold_hours = _percentile(hold_hours, 50)
    mean_hold_hours = _finite(float(np.mean(hold_hours))) if hold_hours else 0.0
    p10_hold_hours = _percentile(hold_hours, 10)
    p90_hold_hours = _percentile(hold_hours, 90)
    long_trade_share = (
        sum(1 for trade in trades if trade.side == "long") / n_trades if n_trades else 0.0
    )

    # ---- order-level activity ----------------------------------------
    # The order rate is measured over the wallet's own span, from its first
    # order to its last, and a span shorter than a day counts as a day: a
    # wallet that placed every order inside one hour has not traded at an
    # hourly rate.
    if orders:
        order_span_days = max(1.0, (orders[-1].time - orders[0].time) / _MS_PER_DAY)
        orders_per_day: float | None = _finite(n_orders / order_span_days)
        order_active_days = len({_utc_day(order.time) for order in orders})
        orders_per_active_day: float | None = _finite(n_orders / order_active_days)
    else:
        orders_per_day = None
        orders_per_active_day = None
    order_interval_cv = (
        _cv_or_none(order_gaps) if n_orders >= MIN_ORDERS_FOR_INTERVAL_CV else None
    )
    order_notional_cv = (
        _cv_or_none([order.notional_usd for order in orders])
        if n_orders >= MIN_ORDERS_FOR_NOTIONAL_CV
        else None
    )
    cloid_ratio = (
        sum(1 for order in orders if order.cloid is not None) / n_orders
        if n_orders
        else None
    )
    twap_ratio = (
        sum(1 for order in orders if order.twap_id is not None) / n_orders
        if n_orders
        else None
    )
    maker_ratio = (
        sum(1 for order in orders if order.is_maker) / n_orders if n_orders else None
    )
    freq_tier = (
        _freq_tier(
            orders_per_day,
            n_orders,
            order_gaps,
            median_hold_hours if hold_hours else None,
        )
        if orders and orders_per_day is not None
        else "unknown"
    )

    # ---- performance -------------------------------------------------
    net_pnls = [trade.net_pnl for trade in trades]
    gross_win = sum(pnl for pnl in net_pnls if pnl > 0.0)
    gross_loss = sum(abs(pnl) for pnl in net_pnls if pnl < 0.0)

    win_rate = sum(1 for pnl in net_pnls if pnl > 0.0) / n_trades if n_trades else 0.0
    if gross_loss > 0.0:
        profit_factor = _finite(gross_win / gross_loss)
    elif gross_win > 0.0:
        # No losers at all: infinity would not survive a parquet round trip.
        profit_factor = PROFIT_FACTOR_SENTINEL
    else:
        profit_factor = 0.0

    expectancy_usd = _finite(float(np.mean(net_pnls))) if net_pnls else 0.0
    # The exchange books PnL on every partial close, so the money of the
    # episodes still open at the end of the window is realised even though
    # those round trips never closed. Leaving it out would understate the
    # wallet's result by the whole open book.
    total_pnl = _finite(sum(trade.pnl for trade in trades) + open_pnl)
    total_fees = _finite(sum(trade.fees for trade in trades) + open_fees)
    net_pnl = _finite(sum(net_pnls) + open_pnl + open_fees)

    ordered = sorted(trades, key=lambda trade: trade.close_time)
    max_trade_drawdown_usd = _max_drawdown(ordered)
    # The account's realised PnL curve, read from the fills in time order.
    # This is the drawdown of the money the wallet actually made, and it
    # exists for a wallet that never closed a round trip.
    max_drawdown_usd = _equity_max_drawdown(fills)
    max_consecutive_losses = _max_consecutive_losses(ordered)
    best_trade_usd = _finite(max(net_pnls)) if net_pnls else 0.0
    worst_trade_usd = _finite(min(net_pnls)) if net_pnls else 0.0

    # ---- funding decomposition ---------------------------------------
    funding_pnl = _finite(sum(_funding_usdc(record) for record in funding))
    # Negative or > 1.0 is meaningful: it says the wallet's profit came (or
    # cost came) from carry rather than from directional trading.
    funding_share_of_pnl = _finite(funding_pnl / abs(total_pnl)) if total_pnl != 0.0 else 0.0
    # Funding is a different economic component: the leaderboard PnL the
    # wallets were selected on includes it, so it is reported next to the
    # trading-only figure instead of being folded into it.
    net_pnl_including_funding = _finite(net_pnl + funding_pnl)

    # ---- machine-vs-human fingerprints -------------------------------
    grouped = _fills_by_coin(fills)
    hour_entropy = _hour_entropy(trades)
    size_cv = _coefficient_of_variation([trade.size for trade in trades])
    pnl_kurtosis = _excess_kurtosis(net_pnls)
    bar_close_ratio = _bar_close_ratio(fills)
    grid_spacing_cv = _grid_spacing_cv(trades, _fills_by_tid(fills))
    fill_interval_cv = _fill_interval_cv(grouped)
    coin_concentration = _coin_concentration(fills)

    return FeatureSet(
        address=address,
        n_fills=n_fills,
        n_trades=n_trades,
        n_coins=n_coins,
        active_days=active_days,
        span_days=span_days,
        trades_per_active_day=_finite(trades_per_active_day),
        fills_per_active_day=_finite(fills_per_active_day),
        median_hold_hours=median_hold_hours,
        mean_hold_hours=mean_hold_hours,
        p10_hold_hours=p10_hold_hours,
        p90_hold_hours=p90_hold_hours,
        long_trade_share=_finite(long_trade_share),
        win_rate=_finite(win_rate),
        profit_factor=_finite(profit_factor),
        expectancy_usd=expectancy_usd,
        total_pnl=total_pnl,
        total_fees=total_fees,
        net_pnl=net_pnl,
        max_drawdown_usd=max_drawdown_usd,
        max_trade_drawdown_usd=max_trade_drawdown_usd,
        max_consecutive_losses=max_consecutive_losses,
        best_trade_usd=best_trade_usd,
        worst_trade_usd=worst_trade_usd,
        funding_pnl=funding_pnl,
        funding_share_of_pnl=funding_share_of_pnl,
        hour_entropy=hour_entropy,
        size_cv=size_cv,
        pnl_kurtosis=pnl_kurtosis,
        bar_close_ratio=bar_close_ratio,
        grid_spacing_cv=grid_spacing_cv,
        fill_interval_cv=fill_interval_cv,
        coin_concentration=coin_concentration,
        n_episodes=int(n_episodes),
        n_closed_episodes=len(closed_episodes),
        n_open_episodes=len(open_episodes),
        median_episode_hold_hours=_finite(median_episode_hold_hours),
        min_episode_hold_hours=_finite(min_episode_hold_hours),
        max_episode_hold_hours=_finite(max_episode_hold_hours),
        max_closed_episode_hold_hours=_finite(max_closed_episode_hold_hours),
        episode_win_rate=_finite(episode_win_rate),
        episode_profit_factor=_finite(episode_profit_factor),
        episode_size_cv=_finite(episode_size_cv),
        open_episode_pnl=_finite(open_pnl),
        net_pnl_including_funding=net_pnl_including_funding,
        n_orders=n_orders,
        orders_per_day=orders_per_day,
        orders_per_active_day=orders_per_active_day,
        order_interval_cv=order_interval_cv,
        order_notional_cv=order_notional_cv,
        cloid_ratio=cloid_ratio,
        twap_ratio=twap_ratio,
        maker_ratio=maker_ratio,
        freq_tier=freq_tier,
    )
