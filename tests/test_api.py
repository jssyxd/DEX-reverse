"""Tests for the Hyperliquid API client against recorded live responses.

The fixtures under `tests/fixtures/` are verbatim captures from the public API.
They exist so the parsing and ordering rules can be pinned without the network.

Note on the leaderboard fixture: the official file re-ranks itself constantly,
so the captured rows are whatever was on the leaderboard at capture time. These
tests assert on structure and on the values that were captured, never on a
particular address ranking.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from hlscan.api import HyperliquidAPI
from hlscan.leaderboard import parse_leaderboard

FIXTURES = Path(__file__).parent / "fixtures"


def _load(name: str) -> list[dict]:
    return json.loads((FIXTURES / name).read_text())


def test_captured_fills_parse_and_arrive_newest_first() -> None:
    raw = _load("fills_bobbybigsize.json")
    fills = [HyperliquidAPI._to_fill(item) for item in raw]

    assert len(fills) == 2000
    assert all(f.coin and f.dir and f.side in {"A", "B"} for f in fills)
    assert all(f.fee <= 0.0 for f in fills), "fees are costs and arrive negative"
    assert all(f.px > 0 and f.sz > 0 for f in fills)

    # The capture is a `userFills` response, which comes back newest first.
    # Nothing in the package consumes that order any more: `fills_between` is
    # the only fills reader and it returns ascending timeline order.
    times = [f.time for f in fills]
    assert times == sorted(times, reverse=True)


def test_fill_delta_mapping() -> None:
    raw = _load("fills_bobbybigsize.json")
    fills = [HyperliquidAPI._to_fill(item) for item in raw]

    by_dir = {}
    for fill in fills:
        by_dir.setdefault(fill.dir, fill)

    assert by_dir["Open Long"].delta == pytest.approx(by_dir["Open Long"].sz)
    assert by_dir["Close Short"].delta == pytest.approx(by_dir["Close Short"].sz)
    assert by_dir["Close Long"].delta == pytest.approx(-by_dir["Close Long"].sz)
    assert by_dir["Open Short"].delta == pytest.approx(-by_dir["Open Short"].sz)


def test_spot_directions_do_not_move_position() -> None:
    raw = _load("fills_spotdust.json")
    fills = [HyperliquidAPI._to_fill(item) for item in raw]
    spot = [f for f in fills if f.dir in {"Spot Dust Conversion", "Buy", "Sell"}]
    assert spot, "fixture should contain spot-side directions"
    assert all(f.delta == 0.0 for f in spot), "spot conversions do not touch perp position"


def test_leaderboard_parses_windows() -> None:
    payload = json.loads((FIXTURES / "leaderboard_sample.json").read_text())
    rows = parse_leaderboard(payload)
    assert len(rows) == 3

    top = rows[0]
    assert top.address == top.address.lower()
    assert top.account_value > 0
    assert top.all_time.pnl > 0
    assert top.all_time.vlm > 0
    # Windows are parsed independently of one another.
    assert top.day.pnl != top.week.pnl or top.day.vlm != top.week.vlm


def test_leaderboard_skips_rows_missing_windows() -> None:
    payload = {
        "leaderboardRows": [
            {
                "ethAddress": "0xabc",
                "accountValue": "1",
                "windowPerformances": [["day", {"pnl": "1", "roi": "0.1", "vlm": "1"}]],
            }
        ]
    }
    assert parse_leaderboard(payload) == []
