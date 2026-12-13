"""The bundle's notes must say what the headline number does not contain.

`net_pnl` is the TRADING result: the booked PnL of the closed round trips plus
the booked PnL of the episodes that were still open at the window edge, less
the fees. It reconciles with the exchange's own sum of `closedPnl` plus fees
over the fills. Funding is a different economic component and is not in it,
so the notes have to say so whenever either of them is material.
"""

from __future__ import annotations

import pytest

from hlscan.api import HyperliquidAPI
from hlscan.pipeline import analyse_address
from hlscan.types import Fill


def _fill(
    *,
    tid: int,
    time: int,
    dir: str,
    px: float,
    sz: float,
    start: float,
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


def _wallet() -> list[Fill]:
    """One closed round trip and one episode that is still open.

    Closed: open 10 at 100, close all at 120 -> 200 booked.
    Open:   open 8 at 90, close 3 at 100 -> 30 booked, the episode stays open.
    """
    return [
        _fill(tid=1, time=1_000, dir="Open Long", px=100.0, sz=10.0, start=0.0),
        _fill(
            tid=2,
            time=2_000,
            dir="Close Long",
            px=120.0,
            sz=10.0,
            start=10.0,
            closed_pnl=200.0,
        ),
        _fill(tid=3, time=3_000, dir="Open Long", px=90.0, sz=8.0, start=0.0),
        _fill(
            tid=4,
            time=4_000,
            dir="Close Long",
            px=100.0,
            sz=3.0,
            start=8.0,
            closed_pnl=30.0,
        ),
    ]


def _funding(usdc: float) -> dict:
    return {
        "time": 5_000,
        "delta": {
            "type": "funding",
            "coin": "BTC",
            "usdc": usdc,
            "szi": 1.0,
            "fundingRate": 0.0001,
        },
    }


class _FakeAPI(HyperliquidAPI):
    """A wallet with a fixed fill history and a fixed funding history."""

    def __init__(self, fills: list[Fill], funding: list[dict]) -> None:
        super().__init__()
        self._fills = list(fills)
        self._funding = list(funding)

    def fills_between(self, address: str, start_ms: int, end_ms: int) -> list[Fill]:
        return list(self._fills)

    def funding(self, address: str, start_ms: int, end_ms: int | None = None) -> list[dict]:
        return list(self._funding)

    def ledger(self, address: str, start_ms: int, end_ms: int | None = None) -> list[dict]:
        return []


def _analyse(funding_usdc: float | None = None):
    funding = [] if funding_usdc is None else [_funding(funding_usdc)]
    return analyse_address(
        _FakeAPI(_wallet(), funding),
        "0xabc",
        start_ms=0,
        end_ms=10_000,
    )


def test_net_pnl_reconciles_with_the_exchange_booked_pnl() -> None:
    """`net_pnl` is the booked PnL of every fill, plus every fee."""
    bundle = _analyse()
    fills = list(bundle.fills)

    booked = sum(fill.closed_pnl for fill in fills)
    fees = sum(fill.fee for fill in fills)

    assert bundle.features.net_pnl == pytest.approx(booked + fees)
    assert bundle.features.net_pnl == pytest.approx(230.0 - 0.4)


def test_the_open_episode_pnl_is_named_and_noted() -> None:
    bundle = _analyse()
    features = bundle.features

    # 30 booked on the episode that never returned to flat.
    assert features.open_episode_pnl == pytest.approx(30.0)
    assert features.net_pnl == pytest.approx(229.6)

    notes = " ".join(bundle.notes)
    assert "still open" in notes
    assert "30.00" in notes


def test_funding_is_reported_next_to_the_trading_result() -> None:
    bundle = _analyse(funding_usdc=50.0)
    features = bundle.features

    # Funding is not folded into the trading result.
    assert features.net_pnl == pytest.approx(229.6)
    assert features.funding_pnl == pytest.approx(50.0)
    assert features.net_pnl_including_funding == pytest.approx(279.6)

    notes = " ".join(bundle.notes)
    assert "funding" in notes
    assert "279.60" in notes


def test_an_immaterial_funding_carry_is_not_worth_a_note() -> None:
    bundle = _analyse(funding_usdc=1.0)
    features = bundle.features

    assert features.funding_pnl == pytest.approx(1.0)
    assert features.net_pnl_including_funding == pytest.approx(230.6)
    assert not any("funding" in note for note in bundle.notes)
