"""Tests for the trade lifecycle reconstruction.

The fixtures under `tests/fixtures/` are verbatim API captures. They are the
only realistic input this module ever sees, so they carry the weight here:
the ordering rule, the position chain and the PnL accounting are all pinned
against real data.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from hlscan.api import HyperliquidAPI
from hlscan.lifecycle import LifecycleReport, reconstruct, reconstruct_trades
from hlscan.types import Fill

FIXTURES = Path(__file__).parent / "fixtures"

#: The API's own side labels, so the synthetic fills below look like the wire.
_SIDE_BY_DIR = {
    "Open Long": "B",
    "Close Long": "A",
    "Open Short": "A",
    "Close Short": "B",
    "Long > Short": "A",
    "Short > Long": "B",
    "Sell": "A",
    "Buy": "B",
    "Spot Dust Conversion": "A",
}


def _fill(
    coin: str = "BTC",
    dir: str = "Open Long",
    sz: float = 1.0,
    px: float = 100.0,
    time: int = 1_000,
    start: float = 0.0,
    closed_pnl: float = 0.0,
    fee: float = -0.1,
) -> Fill:
    return Fill(
        coin=coin,
        px=px,
        sz=sz,
        side=_SIDE_BY_DIR[dir],
        time=time,
        start_position=start,
        dir=dir,
        closed_pnl=closed_pnl,
        fee=fee,
        hash="0x00",
        oid=0,
        crossed=False,
        fee_token="USDC",
        tid=0,
    )


def _fixture_rows(name: str) -> list[dict]:
    return json.loads((FIXTURES / name).read_text())


def _fixture_fills(name: str) -> list[Fill]:
    """The fixture's fills in ascending timeline order.

    The API answers newest-first, and newest-first inside a millisecond, so
    the stable ascending order is `(time, -api_index)`.
    """
    rows = _fixture_rows(name)
    ordered = sorted(enumerate(rows), key=lambda pair: (int(pair[1]["time"]), -pair[0]))
    return [HyperliquidAPI._to_fill(item) for _, item in ordered]


# ---------------------------------------------------------------------------
# single trades
# ---------------------------------------------------------------------------


def test_long_open_add_close_is_one_trade() -> None:
    fills = [
        _fill(dir="Open Long", sz=10, px=100, time=1_000, start=0, fee=-0.1),
        _fill(dir="Open Long", sz=5, px=110, time=2_000, start=10, fee=-0.2),
        # (120 - (10*100 + 5*110) / 15) * 15
        _fill(dir="Close Long", sz=15, px=120, time=5_000, start=15, closed_pnl=250.0, fee=-0.3),
    ]

    trades = reconstruct_trades(fills)

    assert len(trades) == 1
    trade = trades[0]
    assert trade.coin == "BTC"
    assert trade.side == "long"
    assert trade.open_time == 1_000
    assert trade.close_time == 5_000
    assert trade.open_px == pytest.approx(1550 / 15)
    assert trade.close_px == pytest.approx(120.0)
    assert trade.size == pytest.approx(15.0)
    assert trade.closed_size == pytest.approx(15.0)
    assert trade.pnl == pytest.approx(250.0)
    assert trade.fees == pytest.approx(-0.6)
    assert trade.net_pnl == pytest.approx(249.4)
    assert trade.hold_seconds == pytest.approx(4.0)
    assert trade.n_fills == 3
    # The account's own prices: 100 (open), 110 (add), 120 (close).
    assert trade.mfe == pytest.approx((120 - 1550 / 15) * 15)
    assert trade.mae == pytest.approx((1550 / 15 - 100) * 15)


def test_short_trade_has_a_short_side_and_the_right_pnl_sign() -> None:
    fills = [
        _fill(dir="Open Short", sz=10, px=100, time=1_000, start=0),
        # (100 - 90) * 10
        _fill(dir="Close Short", sz=10, px=90, time=3_000, start=-10, closed_pnl=100.0),
    ]

    trades = reconstruct_trades(fills)

    assert len(trades) == 1
    trade = trades[0]
    assert trade.side == "short"
    assert trade.open_px == pytest.approx(100.0)
    assert trade.close_px == pytest.approx(90.0)
    assert trade.pnl == pytest.approx(100.0)
    assert trade.size == pytest.approx(10.0)
    assert trade.hold_seconds == pytest.approx(2.0)
    assert trade.is_win


def test_losing_trade_has_a_negative_pnl() -> None:
    fills = [
        _fill(dir="Open Long", sz=10, px=100, time=1_000, start=0),
        _fill(dir="Close Long", sz=10, px=90, time=2_000, start=10, closed_pnl=-100.0),
    ]

    trade = reconstruct_trades(fills)[0]

    assert trade.pnl == pytest.approx(-100.0)
    assert not trade.is_win


def test_direction_flip_ends_the_trade_and_starts_the_opposite_one() -> None:
    fills = [
        _fill(dir="Open Long", sz=10, px=100, time=1_000, start=0, fee=-0.1),
        # The flip closes the 10 long and opens 5 short in one fill.
        _fill(dir="Long > Short", sz=15, px=110, time=2_000, start=10, closed_pnl=100.0, fee=-0.2),
        _fill(dir="Close Short", sz=5, px=100, time=3_000, start=-5, closed_pnl=50.0, fee=-0.3),
    ]

    trades = reconstruct_trades(fills)

    assert len(trades) == 2
    first, second = trades
    assert first.side == "long"
    assert first.open_px == pytest.approx(100.0)
    assert first.close_px == pytest.approx(110.0)
    assert first.pnl == pytest.approx(100.0)
    assert first.size == pytest.approx(10.0)
    assert first.closed_size == pytest.approx(10.0)
    assert first.n_fills == 2
    assert second.side == "short"
    assert second.open_px == pytest.approx(110.0)
    assert second.close_px == pytest.approx(100.0)
    assert second.pnl == pytest.approx(50.0)
    assert second.size == pytest.approx(5.0)
    assert second.open_time == 2_000
    assert second.close_time == 3_000
    # The flip fill is charged to the trade it closes, and is not counted
    # again as a fill of the trade it opens.
    assert first.fees == pytest.approx(-0.3)
    assert second.fees == pytest.approx(-0.3)
    assert second.n_fills == 1


def test_position_open_before_the_window_is_reconstructed_from_the_chain() -> None:
    # The short was opened before this window, so the exchange's own PnL is
    # the only statement about its entry price.
    fills = [
        _fill(dir="Close Short", sz=10, px=90, time=2_000, start=-10, closed_pnl=100.0),
    ]

    trades = reconstruct_trades(fills)

    assert len(trades) == 1
    trade = trades[0]
    assert trade.side == "short"
    assert trade.open_px == pytest.approx(100.0)
    assert trade.close_px == pytest.approx(90.0)
    assert trade.pnl == pytest.approx(100.0)
    assert trade.size == pytest.approx(10.0)


def test_position_still_open_at_the_end_is_not_a_trade() -> None:
    fills = [_fill(dir="Open Long", sz=10, px=100, time=1_000, start=0)]

    assert reconstruct_trades(fills) == []


# ---------------------------------------------------------------------------
# chains, gaps and skipped fills
# ---------------------------------------------------------------------------


def test_missing_fill_is_reported_as_a_gap_and_no_trade_crosses_it() -> None:
    fills = [
        _fill(dir="Open Long", sz=10, px=100, time=1_000, start=0),
        _fill(dir="Close Long", sz=10, px=120, time=2_000, start=10, closed_pnl=200.0),
        _fill(dir="Open Long", sz=20, px=130, time=3_000, start=0),
        # A fill that closed 5 of that position never arrived.
        _fill(dir="Close Long", sz=15, px=150, time=5_000, start=15, closed_pnl=300.0),
    ]

    report = reconstruct(fills)

    assert len(report.gaps) == 1
    assert "BTC" in report.gaps[0]
    assert "chain gap" in report.gaps[0]
    # The trade that closed before the gap survives, the one after it does not.
    assert len(report.trades) == 1
    assert report.trades[0].pnl == pytest.approx(200.0)
    assert report.trades[0].close_time == 2_000


def test_fill_that_books_pnl_while_flat_is_a_gap() -> None:
    # A close with no position to close: the chain and the fill disagree.
    fills = [
        _fill(dir="Close Long", sz=10, px=120, time=1_000, start=0, closed_pnl=200.0),
        _fill(dir="Open Long", sz=10, px=130, time=2_000, start=-10),
    ]

    report = reconstruct(fills)

    assert report.trades == ()
    assert len(report.gaps) == 1
    assert "books" in report.gaps[0]


def test_spot_only_coin_produces_no_trade_and_is_counted_as_skipped() -> None:
    fills = [
        _fill(coin="PURR/USDC", dir="Sell", sz=1.0, px=0.09, time=1_000, start=100.0, fee=0.0),
        _fill(coin="PURR/USDC", dir="Spot Dust Conversion", sz=0.5, px=0.09, time=2_000, start=99.0),
    ]

    report = reconstruct(fills)

    assert report.trades == ()
    assert report.gaps == ()
    assert report.skipped_fills == 2


def test_coins_are_reconstructed_independently() -> None:
    fills = [
        _fill(coin="BTC", dir="Open Long", sz=10, px=100, time=1_000, start=0),
        _fill(coin="ETH", dir="Open Short", sz=10, px=200, time=1_100, start=0),
        _fill(coin="BTC", dir="Close Long", sz=10, px=120, time=2_000, start=10, closed_pnl=200.0),
        _fill(coin="ETH", dir="Close Short", sz=10, px=180, time=2_100, start=-10, closed_pnl=200.0),
    ]

    trades = reconstruct_trades(fills)

    assert [(t.coin, t.side) for t in trades] == [("BTC", "long"), ("ETH", "short")]
    assert all(t.pnl == pytest.approx(200.0) for t in trades)
    assert trades[0].open_px == pytest.approx(100.0)
    assert trades[1].open_px == pytest.approx(200.0)


def test_empty_input_is_not_an_error() -> None:
    report = reconstruct([])

    assert report == LifecycleReport(trades=(), gaps=(), skipped_fills=0)
    assert reconstruct_trades([]) == []


# ---------------------------------------------------------------------------
# real captures
# ---------------------------------------------------------------------------


def test_real_capture_has_no_chain_gaps() -> None:
    # 2000 fills over 11 coins, every transition of the position chain holds.
    report = reconstruct(_fixture_fills("fills_bobbybigsize.json"))

    assert report.gaps == ()
    assert report.skipped_fills == 0


def test_real_capture_contains_no_closed_round_trip() -> None:
    """The capture is pure position maintenance: no coin returns to flat.

    Every coin is still holding what it held at the start of the window, so
    there is no closed round trip to reconstruct and no trade may be
    invented from the partial closes.
    """
    report = reconstruct(_fixture_fills("fills_bobbybigsize.json"))

    assert report.trades == ()
    assert sum(t.pnl for t in report.trades) == pytest.approx(0.0)
    assert sum(t.fees for t in report.trades) == pytest.approx(0.0)


def test_real_capture_with_spot_conversions_reconciles_with_the_raw_fills() -> None:
    fills = _fixture_fills("fills_spotdust.json")
    perp = [f for f in fills if f.delta != 0.0]

    report = reconstruct(fills)

    assert report.gaps == ()
    assert report.trades
    # The spot conversions move no perp position, so they are skipped.
    assert report.skipped_fills == len(fills) - len(perp)
    # Every closed round trip is a real trade: its pnl and its fees are the
    # raw fills' own numbers, with nothing left over.
    assert sum(t.pnl for t in report.trades) == pytest.approx(sum(f.closed_pnl for f in perp))
    assert sum(t.fees for t in report.trades) == pytest.approx(sum(f.fee for f in perp))
    for trade in report.trades:
        assert trade.closed_size == pytest.approx(trade.size)
        assert trade.pnl != 0.0


def test_same_millisecond_order_does_not_change_the_result() -> None:
    rows = _fixture_rows("fills_spotdust.json")
    by_api_index = [
        HyperliquidAPI._to_fill(item)
        for _, item in sorted(enumerate(rows), key=lambda pair: (int(pair[1]["time"]), -pair[0]))
    ]
    by_tid = [
        HyperliquidAPI._to_fill(item)
        for _, item in sorted(enumerate(rows), key=lambda pair: (int(pair[1]["time"]), int(pair[1]["tid"])))
    ]

    # The two orders differ (the tid tie-break does not preserve the API's
    # order inside a millisecond), the reconstruction does not.
    assert [f.tid for f in by_api_index] != [f.tid for f in by_tid]
    assert reconstruct_trades(by_api_index) == reconstruct_trades(by_tid)
