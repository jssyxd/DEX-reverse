"""Tests for the strategy-rule extraction.

The point of this module is to state rules that are actually in the fills,
with the evidence attached, and to say plainly when a rule is absent.
"""

from __future__ import annotations

import pytest

from hlscan.strategy import analyse
from hlscan.types import Fill

DAY_START_MS = 1_704_067_200_000
HOUR_MS = 3_600_000


def _fill(
    *,
    tid: int,
    time: int,
    coin: str = "BTC",
    px: float = 100.0,
    sz: float = 1.0,
    start_position: float = 0.0,
    delta: float | None = None,
    dir: str = "Open Long",
) -> Fill:
    return Fill(
        coin=coin,
        px=px,
        sz=sz,
        side="B",
        time=time,
        start_position=start_position,
        dir=dir,
        closed_pnl=0.0,
        fee=-0.1,
        hash="0x0",
        oid=tid,
        crossed=True,
        fee_token="USDC",
        tid=tid,
    )


def _grid_fills(n: int = 30, step_pct: float = 0.01) -> list[Fill]:
    """A ladder that adds at a fixed percentage step."""
    fills: list[Fill] = []
    position = 0.0
    for i in range(n):
        px = 100.0 * (1.0 + step_pct / 100.0) ** i
        fills.append(
            _fill(
                tid=i + 1,
                time=DAY_START_MS + i * HOUR_MS,
                px=px,
                start_position=position,
                dir="Open Long",
            )
        )
        position += 1.0
    return fills


def test_an_even_ladder_is_reported_as_a_grid() -> None:
    report = analyse(_grid_fills(), [], "0xgrid", 90)

    names = {rule.name for rule in report.rules}
    assert "grid_ladder" in names
    grid = next(r for r in report.rules if r.name == "grid_ladder")
    assert "evenly spaced" in grid.statement
    assert grid.n_support >= 8


def test_an_even_ladder_is_not_reported_when_the_steps_are_random() -> None:
    """A ladder whose steps wander is not a grid."""
    fills: list[Fill] = []
    position = 0.0
    for i in range(30):
        px = 100.0 + (i * 7.3) % 11.0
        fills.append(
            _fill(tid=i + 1, time=DAY_START_MS + i * HOUR_MS, px=px, start_position=position)
        )
        position += 1.0

    report = analyse(fills, [], "0xrandom", 90)

    assert "grid_ladder" not in {rule.name for rule in report.rules}
    assert any("evenly spaced" in absent for absent in report.absent)


def test_a_short_run_of_fills_is_not_a_ladder() -> None:
    """Three fills at one price are not a price ladder."""
    report = analyse(_grid_fills(n=4), [], "0xtiny", 90)

    assert "grid_ladder" not in {rule.name for rule in report.rules}


def test_an_empty_wallet_reports_nothing_found() -> None:
    report = analyse([], [], "0xempty", 90)

    assert report.n_fills == 0
    assert report.rules == ()
    assert report.absent


def test_a_wallet_with_one_coin_reports_the_concentration() -> None:
    report = analyse(_grid_fills(), [], "0xone", 90)

    concentration = [r for r in report.rules if r.name == "coin_concentration"]
    assert concentration
    assert concentration[0].coverage == pytest.approx(1.0)


def test_the_absent_list_names_what_was_looked_for() -> None:
    report = analyse(_grid_fills(), [], "0xgrid", 90)

    assert report.absent
    for entry in report.absent:
        assert entry.strip()


def test_the_report_serialises() -> None:
    import json

    report = analyse(_grid_fills(), [], "0xgrid", 90)
    payload = json.dumps(report.as_dict(), default=str)

    assert "grid_ladder" in payload
    assert json.loads(payload)["address"] == "0xgrid"
