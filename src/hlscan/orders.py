"""The orders a wallet placed, recovered from the fills the API returns.

The API reports executions, not decisions. One taker order that sweeps the
book comes back as dozens of fill records that share one `oid` and one
millisecond, so a fill count measures how the book was matched, not how
often the wallet acted. Grouping the fills back into their orders is what
makes "how fast does this wallet trade" answerable at all.

This module does that grouping and nothing else, so the order-level
features and the classifier can be built on it without either of them
reaching for fill-level detail.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass

from .types import Fill

__all__ = ["Order", "group_orders"]


@dataclass(frozen=True, slots=True)
class Order:
    """One order the wallet placed, collapsed from the fills it produced.

    `key` is `str(oid)`, or `f"{time}:{coin}:{side}:{tid}"` for a fill the
    API returned without an order id. `time` is the earliest fill of the
    order, and `notional_usd` is the sum of its fill notionals.
    """

    key: str
    time: int
    coin: str
    side: str
    notional_usd: float
    n_fills: int
    is_maker: bool
    cloid: str | None
    twap_id: str | None


def group_orders(fills: Sequence[Fill]) -> list[Order]:
    """Collapse fills into orders, keyed by oid, sorted by time ascending."""
    keys: list[str] = []
    earliest: dict[str, int] = {}
    notional: dict[str, float] = {}
    counts: dict[str, int] = {}
    maker: dict[str, bool] = {}
    first: dict[str, Fill] = {}
    cloids: dict[str, str | None] = {}
    twap_ids: dict[str, str | None] = {}

    for fill in fills:
        if fill.oid is None:
            key = f"{fill.time}:{fill.coin}:{fill.side}:{fill.tid}"
        else:
            key = str(fill.oid)
        if key not in earliest:
            keys.append(key)
            earliest[key] = fill.time
            notional[key] = 0.0
            counts[key] = 0
            maker[key] = True
            first[key] = fill
            cloids[key] = None
            twap_ids[key] = None
        if fill.time < earliest[key]:
            earliest[key] = fill.time
        notional[key] += fill.px * fill.sz
        counts[key] += 1
        maker[key] = maker[key] and not fill.crossed
        if cloids[key] is None and fill.cloid is not None:
            cloids[key] = fill.cloid
        if twap_ids[key] is None and fill.twap_id is not None:
            twap_ids[key] = fill.twap_id

    orders = [
        Order(
            key=key,
            time=earliest[key],
            coin=first[key].coin,
            side=first[key].side,
            notional_usd=notional[key],
            n_fills=counts[key],
            is_maker=maker[key],
            cloid=cloids[key],
            twap_id=twap_ids[key],
        )
        for key in keys
    ]
    orders.sort(key=lambda order: order.time)
    return orders
