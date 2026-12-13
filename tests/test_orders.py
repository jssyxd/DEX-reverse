"""Tests for collapsing fills into the orders that produced them.

The grouping is what turns an execution count into a count of decisions, so
the cases here pin the four properties the features rely on: one order per
`oid`, the notional of the whole order, the earliest fill as its time, and a
stable ascending order.
"""

from __future__ import annotations

import pytest

from hlscan.orders import group_orders
from hlscan.types import Fill

DAY_START_MS = 1_704_067_200_000


def _fill(
    *,
    oid: int | None = 1,
    time: int = DAY_START_MS,
    px: float = 100.0,
    sz: float = 1.0,
    coin: str = "BTC",
    side: str = "B",
    crossed: bool = True,
    tid: int = 1,
    cloid: str | None = None,
    twap_id: str | None = None,
) -> Fill:
    return Fill(
        coin=coin,
        px=px,
        sz=sz,
        side=side,
        time=time,
        start_position=0.0,
        dir="Open Long",
        closed_pnl=0.0,
        fee=0.0,
        hash="0x0",
        oid=oid,  # type: ignore[arg-type]
        crossed=crossed,
        fee_token="USDC",
        tid=tid,
        cloid=cloid,
        twap_id=twap_id,
    )


def test_fills_sharing_one_oid_collapse_into_one_order() -> None:
    """A sweeping taker order is many fills and one decision."""
    fills = [
        _fill(oid=7, time=DAY_START_MS, px=100.0, sz=2.0, tid=1),
        _fill(oid=7, time=DAY_START_MS, px=101.0, sz=3.0, tid=2),
        _fill(oid=7, time=DAY_START_MS + 1, px=102.0, sz=5.0, tid=3),
    ]

    orders = group_orders(fills)

    assert len(orders) == 1
    assert orders[0].key == "7"
    assert orders[0].n_fills == 3
    assert orders[0].notional_usd == pytest.approx(2 * 100.0 + 3 * 101.0 + 5 * 102.0)


def test_the_order_time_is_the_earliest_fill() -> None:
    """The API returns a sweep newest first, so the last fill is not the order."""
    fills = [
        _fill(oid=7, time=DAY_START_MS + 5, tid=1),
        _fill(oid=7, time=DAY_START_MS + 2, tid=2),
        _fill(oid=7, time=DAY_START_MS + 9, tid=3),
    ]

    orders = group_orders(fills)

    assert orders[0].time == DAY_START_MS + 2


def test_a_fill_without_an_oid_still_forms_an_order() -> None:
    fills = [_fill(oid=None, time=DAY_START_MS, coin="ETH", side="A", tid=42)]

    orders = group_orders(fills)

    assert len(orders) == 1
    assert orders[0].key == f"{DAY_START_MS}:ETH:A:42"
    assert orders[0].n_fills == 1


def test_orders_come_back_sorted_by_time() -> None:
    fills = [
        _fill(oid=3, time=DAY_START_MS + 2_000, tid=1),
        _fill(oid=1, time=DAY_START_MS, tid=2),
        _fill(oid=2, time=DAY_START_MS + 1_000, tid=3),
    ]

    orders = group_orders(fills)

    assert [order.key for order in orders] == ["1", "2", "3"]
    assert [order.time for order in orders] == sorted(order.time for order in orders)


def test_an_order_is_maker_only_when_every_fill_rested() -> None:
    fills = [
        _fill(oid=1, crossed=False, tid=1),
        _fill(oid=1, crossed=False, tid=2),
        _fill(oid=2, crossed=False, tid=3),
        _fill(oid=2, crossed=True, tid=4),
    ]

    orders = {order.key: order for order in group_orders(fills)}

    assert orders["1"].is_maker is True
    assert orders["2"].is_maker is False


def test_the_order_carries_the_client_id_and_twap_of_its_fills() -> None:
    fills = [
        _fill(oid=1, tid=1, cloid=None, twap_id=None),
        _fill(oid=1, tid=2, cloid="0xabc", twap_id="12"),
    ]

    order = group_orders(fills)[0]

    assert order.cloid == "0xabc"
    assert order.twap_id == "12"


def test_no_fills_gives_no_orders() -> None:
    assert group_orders([]) == []



class _StubApi:
    """Serves one wallet's fills to the cheap screen."""

    def __init__(self, rows: list[dict]) -> None:
        self._rows = rows

    def info(self, body: dict) -> list[dict]:
        return self._rows


def test_the_fast_screen_counts_orders_not_fills() -> None:
    """The cheap screen must not call a sweeping whale a machine.

    The wallet returns 2000 fills from 20 orders, so a fill rate reads as a
    machine and an order rate reads as a whale.
    """
    import json
    from pathlib import Path

    from hlscan.fastscreen import fast_screen

    rows = json.loads(
        (Path(__file__).parent / "fixtures" / "fills_whale_sweep.json").read_text()
    )
    screen = fast_screen(_StubApi(rows), "0xwhale")

    assert screen.fills == 2000
    assert screen.orders == 20
    assert screen.orders_per_day < 1.0
    assert screen.fills_per_day > 1.0
