"""The reconstructed result must match the money the exchange booked.

A partial close books PnL at once, so an episode that never returns to flat
still carries realised money. The reconstruction reports that money apart from
the closed round trips, and the two together must equal the sum of the
`closedPnl` fields of the raw fills.
"""

from __future__ import annotations

import pytest

from hlscan.lifecycle import reconstruct
from hlscan.types import Fill


def make_fill(
    *,
    tid: int,
    time: int,
    coin: str = "BTC",
    side: str = "B",
    sz: float = 1.0,
    px: float = 100.0,
    start_position: float = 0.0,
    closed_pnl: float = 0.0,
    fee: float = -0.1,
    dir_: str = "Open Long",
) -> Fill:
    return Fill(
        coin=coin,
        px=px,
        sz=sz,
        side=side,
        time=time,
        start_position=start_position,
        closed_pnl=closed_pnl,
        fee=fee,
        dir=dir_,
        hash="0xtest",
        oid=tid,
        crossed=True,
        fee_token="USDC",
        tid=tid,
    )


def test_partial_close_then_open_position_keeps_its_booked_pnl() -> None:
    """A wallet that closes part of a position books PnL immediately.

    The position never returns to flat, so the episode is not a closed round
    trip, but the money is real and must not vanish.
    """
    fills = [
        # Open a long of 10 at 100.
        make_fill(tid=1, time=1_000, side="B", sz=10.0, start_position=0.0),
        # Close 4 of it at 110: the exchange books 4 * (110 - 100) = 40.
        make_fill(
            tid=2,
            time=2_000,
            side="A",
            sz=4.0,
            px=110.0,
            start_position=10.0,
            closed_pnl=40.0,
            dir_="Close Long",
        ),
    ]

    report = reconstruct(fills)

    assert report.trades == ()
    assert report.open_pnl == pytest.approx(40.0)
    # The booked PnL of the fills, the same number.
    assert sum(f.closed_pnl for f in fills) == pytest.approx(40.0)


def test_closed_and_open_pnl_add_up_to_the_booked_pnl() -> None:
    """One closed round trip plus one still-open episode, fully reconciled."""
    fills = [
        # A complete round trip: open 5 at 100, close all at 120.
        make_fill(tid=1, time=1_000, side="B", sz=5.0, start_position=0.0),
        make_fill(
            tid=2,
            time=2_000,
            side="A",
            sz=5.0,
            px=120.0,
            start_position=5.0,
            closed_pnl=100.0,
            dir_="Close Long",
        ),
        # A second episode that is only partially closed.
        make_fill(tid=3, time=3_000, side="B", sz=8.0, start_position=0.0),
        make_fill(
            tid=4,
            time=4_000,
            side="A",
            sz=3.0,
            px=90.0,
            start_position=8.0,
            closed_pnl=-30.0,
            dir_="Close Long",
        ),
    ]

    report = reconstruct(fills)

    closed_total = sum(t.pnl for t in report.trades)
    assert len(report.trades) == 1
    assert closed_total == pytest.approx(100.0)
    assert report.open_pnl == pytest.approx(-30.0)
    assert closed_total + report.open_pnl == pytest.approx(
        sum(f.closed_pnl for f in fills)
    )


def test_a_fully_closed_episode_reports_no_open_pnl() -> None:
    fills = [
        make_fill(tid=1, time=1_000, side="B", sz=5.0, start_position=0.0),
        make_fill(
            tid=2,
            time=2_000,
            side="A",
            sz=5.0,
            px=120.0,
            start_position=5.0,
            closed_pnl=100.0,
            dir_="Close Long",
        ),
    ]

    report = reconstruct(fills)

    assert report.open_pnl == 0.0
    assert report.open_fees == 0.0


def test_features_include_the_open_pnl_in_the_totals() -> None:
    """The wallet's result must not lose the money of its open book."""
    from hlscan.features import compute_features

    fills = [
        make_fill(tid=1, time=1_000, side="B", sz=8.0, start_position=0.0),
        make_fill(
            tid=2,
            time=2_000,
            side="A",
            sz=3.0,
            px=90.0,
            start_position=8.0,
            closed_pnl=-30.0,
            dir_="Close Long",
        ),
    ]

    report = reconstruct(fills)
    features = compute_features(
        "0xtest",
        fills,
        report.trades,
        open_pnl=report.open_pnl,
        open_fees=report.open_fees,
    )

    assert features.total_pnl == pytest.approx(-30.0)
    # One fee of -0.1 per fill, so -0.2 in total.
    assert features.total_fees == pytest.approx(-0.2)
    assert features.net_pnl == pytest.approx(-30.2)
    assert features.net_pnl == pytest.approx(
        sum(f.closed_pnl for f in fills) + sum(f.fee for f in fills)
    )
