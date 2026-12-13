"""Regression tests for the ordering rules that the position chain depends on.

The chain invariant `next.start_position == prev.start_position + prev.delta`
is the ground truth for fill order. These tests pin the ordering that keeps it
closed, so a future refactor of `api.py` cannot silently break it.
"""

from __future__ import annotations

import collections
import json
from pathlib import Path

import pytest

from hlscan.api import HyperliquidAPI
from hlscan.types import Fill

FIXTURES = Path(__file__).parent / "fixtures"

#: Signed change applied by a fill, verified against the live API.
DELTA = {
    "Open Long": 1,
    "Close Long": -1,
    "Open Short": -1,
    "Close Short": 1,
    "Long > Short": -1,
    "Short > Long": 1,
}


def _chain_transitions(fills: list[Fill]) -> tuple[int, int]:
    """Count chain transitions that do and do not close."""
    by_coin: dict[str, list[Fill]] = collections.defaultdict(list)
    for fill in fills:
        by_coin[fill.coin].append(fill)

    ok = 0
    bad = 0
    for rows in by_coin.values():
        for prev, cur in zip(rows, rows[1:]):
            if prev.dir not in DELTA:
                continue
            predicted = prev.start_position + DELTA[prev.dir] * prev.sz
            if abs(predicted - cur.start_position) < 1e-6:
                ok += 1
            else:
                bad += 1
    return ok, bad


def _sorted_by_api_order(raw: list[dict]) -> list[Fill]:
    """Order fills the way the API serves them: ascending time, newest-first within a ms."""
    ordered = sorted(enumerate(raw), key=lambda pair: (pair[1]["time"], -pair[0]))
    return [HyperliquidAPI._to_fill(item) for _, item in ordered]


@pytest.mark.parametrize("fixture", ["fills_bobbybigsize.json", "fills_spotdust.json"])
def test_api_order_keeps_position_chain_closed(fixture: str) -> None:
    raw = json.loads((FIXTURES / fixture).read_text())
    ok, bad = _chain_transitions(_sorted_by_api_order(raw))
    assert bad == 0, f"{fixture}: {bad} broken chain transitions"
    assert ok > 0


@pytest.mark.parametrize("fixture", ["fills_bobbybigsize.json", "fills_spotdust.json"])
def test_tid_order_breaks_the_chain(fixture: str) -> None:
    """Pin the reason the API index is used rather than `tid`.

    If this test ever starts passing, the ordering rule can be simplified. Until
    then it documents that `tid` is the wrong tie-breaker.
    """
    raw = json.loads((FIXTURES / fixture).read_text())
    by_tid = sorted(enumerate(raw), key=lambda pair: (pair[1]["time"], pair[1]["tid"]))
    fills = [HyperliquidAPI._to_fill(item) for _, item in by_tid]
    _ok, bad = _chain_transitions(fills)
    assert bad > 0, "tid ordering unexpectedly closed the chain; revisit the ordering rule"


def test_fee_sign_is_not_always_negative() -> None:
    """Fees are usually negative (taker cost) but maker rebates arrive positive.

    The contract must not claim a fixed sign.
    """
    raw = json.loads((FIXTURES / "fills_spotdust.json").read_text())
    fees = [float(item["fee"]) for item in raw]
    assert any(f > 0 for f in fees), "expected at least one positive fee (maker rebate)"
    assert any(f == 0 for f in fees), "expected at least one zero fee"
