"""A trade's price ladder must come from the fills the trade owns.

The reconstruction knows which fills belong to which trade, and it says so:
every trade carries the ids of its fills. A consumer that rebuilds the ladder
from the trade's time window instead gets it wrong, because the previous
trade's closing fill can share the millisecond of this trade's opening fill
and because a `Close Short` fill has a positive delta. The window then hands
a neighbouring trade's exit to this trade's ladder, and the feature changes
with the millisecond the trades happen to share.
"""

from __future__ import annotations

import pytest

from hlscan.features import compute_features
from hlscan.lifecycle import reconstruct
from hlscan.types import Fill

#: The short trade closes and the long trade opens in the same millisecond.
SAME_MS = 2_000
#: The same wallet, with the long trade opening one millisecond later.
NEXT_MS = 2_001

#: The ladder of the long trade: 100 / 110 / 120. The price step ratios are
#: 1.1 and 1.0909..., whose coefficient of variation is this.
EXPECTED_GRID_CV = 0.004149377593361073


def _fill(
    *,
    tid: int,
    time: int,
    dir: str,
    px: float,
    sz: float = 10.0,
    start: float = 0.0,
    closed_pnl: float = 0.0,
    fee: float = -0.1,
) -> Fill:
    return Fill(
        coin="BTC",
        px=px,
        sz=sz,
        side="A" if dir in {"Close Long", "Open Short", "Long > Short"} else "B",
        time=time,
        start_position=start,
        dir=dir,
        closed_pnl=closed_pnl,
        fee=fee,
        hash="0x0",
        oid=tid,
        crossed=True,
        fee_token="USDC",
        tid=tid,
    )


def _wallet(long_open_ms: int) -> list[Fill]:
    """A short that closes at 90, then a long built at 100 / 110 / 120.

    The short's close and the long's open share the millisecond when
    `long_open_ms` is `SAME_MS`. The fills are given in ascending timeline
    order; inside one millisecond the API answers newest-first, so the two
    fills of that millisecond are given in that order too.
    """
    short_open = _fill(tid=1, time=1_000, dir="Open Short", px=100.0, start=0.0)
    # (100 - 90) * 10 = 100 booked by the exchange.
    short_close = _fill(
        tid=2,
        time=SAME_MS,
        dir="Close Short",
        px=90.0,
        start=-10.0,
        closed_pnl=100.0,
    )
    long_open = _fill(tid=3, time=long_open_ms, dir="Open Long", px=100.0, start=0.0)
    if long_open_ms == SAME_MS:
        head = [short_open, long_open, short_close]
    else:
        head = [short_open, short_close, long_open]
    return head + [
        _fill(tid=4, time=3_000, dir="Open Long", px=110.0, start=10.0),
        _fill(tid=5, time=4_000, dir="Open Long", px=120.0, start=20.0),
        # The entry is (100 + 110 + 120) / 3 = 110, so (120 - 110) * 30 = 300.
        _fill(
            tid=6,
            time=5_000,
            dir="Close Long",
            px=120.0,
            sz=30.0,
            start=30.0,
            closed_pnl=300.0,
        ),
    ]


def _long_trade(report) -> "object":
    trades = [trade for trade in report.trades if trade.side == "long"]
    assert len(trades) == 1
    return trades[0]


def test_a_trade_owns_its_fills() -> None:
    report = reconstruct(_wallet(SAME_MS))

    assert len(report.trades) == 2
    long_trade = _long_trade(report)
    short_trade = next(t for t in report.trades if t.side == "short")
    # The long trade owns the three add-on fills and the closing fill.
    assert long_trade.fill_tids == (3, 4, 5, 6)
    assert long_trade.n_fills == len(long_trade.fill_tids)
    # The short trade owns its own two fills, and the two trades share no
    # fill.
    assert short_trade.fill_tids == (1, 2)
    assert set(long_trade.fill_tids).isdisjoint(short_trade.fill_tids)


def test_every_fill_is_owned_by_exactly_one_trade() -> None:
    wallet = _wallet(SAME_MS)
    report = reconstruct(wallet)

    owned = [tid for trade in report.trades for tid in trade.fill_tids]
    assert sorted(owned) == sorted(fill.tid for fill in wallet)
    assert sum(trade.n_fills for trade in report.trades) == len(wallet)


def test_the_ladder_holds_no_foreign_fill() -> None:
    """The short's close is not in the long trade's ladder.

    It shares the millisecond of the long's open, and its delta is positive,
    so a time window would pick it up as an add-on of the long.
    """
    wallet = _wallet(SAME_MS)
    report = reconstruct(wallet)
    long_trade = _long_trade(report)

    assert 2 not in long_trade.fill_tids, "the short's close belongs to the short"
    ladder = [
        fill.px
        for fill in wallet
        if fill.tid in long_trade.fill_tids and fill.delta > 0.0
    ]
    assert ladder == [100.0, 110.0, 120.0]


def test_grid_spacing_cv_does_not_depend_on_a_shared_millisecond() -> None:
    """The same wallet, the same trades, the same feature.

    Before the ladder was rebuilt from the fills a trade owns, the long's
    window began at the millisecond of the short's close, so the short's
    exit price entered the ladder and the feature moved by 81 %.
    """
    same = reconstruct(_wallet(SAME_MS))
    later = reconstruct(_wallet(NEXT_MS))

    same_features = compute_features("0xabc", _wallet(SAME_MS), same.trades)
    later_features = compute_features("0xabc", _wallet(NEXT_MS), later.trades)

    assert same_features.grid_spacing_cv == pytest.approx(EXPECTED_GRID_CV)
    assert later_features.grid_spacing_cv == pytest.approx(EXPECTED_GRID_CV)
    assert same_features.grid_spacing_cv == pytest.approx(
        later_features.grid_spacing_cv
    )


def test_the_reconstruction_survives_a_shared_millisecond() -> None:
    """The chain, not the millisecond, decides the order of the fills."""
    same = reconstruct(_wallet(SAME_MS))
    later = reconstruct(_wallet(NEXT_MS))

    assert same.gaps == ()
    assert later.gaps == ()
    assert [t.side for t in same.trades] == [t.side for t in later.trades]
    assert [t.pnl for t in same.trades] == [t.pnl for t in later.trades]
    assert [t.n_fills for t in same.trades] == [t.n_fills for t in later.trades]
