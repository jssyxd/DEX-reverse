"""Regression tests for funding pagination.

The `userFunding` endpoint pays many coins at the same timestamp. Paging it by
advancing `startTime` and concatenating raw pages double-counts those shared
timestamps: on a real wallet the summed `delta.usdc` came out 18.5x too large.

The endpoint also caps a response at 500 rows and returns the OLDEST 500 rows
of the requested window, so a window holding more than 500 payments is cut at
its old end and the loss is invisible. `tests/fixtures/funding_7d.json` is a
full seven-day capture of that shape: 6 129 payments over 168 hourly
timestamps for one wallet that holds 39 coins.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from hlscan.api import FUNDING_ROW_CAP, FundingWindowCapped, HyperliquidAPI

FIXTURES = Path(__file__).parent / "fixtures"

#: Address the funding capture was taken from.
CAPTURE_ADDRESS = "0xf5d81a135f756ca16544e53c20fc20643ec3ad53"


class FakeAPI(HyperliquidAPI):
    """Replays a fixed set of funding rows, honouring startTime and endTime."""

    def __init__(self, rows: list[dict]) -> None:
        super().__init__()
        self.rows = rows
        self.calls: list[tuple[int, int]] = []

    def _post(self, body: dict) -> object:
        start = int(body["startTime"])
        end = int(body["endTime"])
        self.calls.append((start, end))
        selected = [r for r in self.rows if start <= int(r["time"]) <= end]
        return selected[:500]


class CappedAPI(HyperliquidAPI):
    """Replays funding rows the way the live endpoint does.

    The live endpoint answers with at most 500 rows, always the oldest 500 of
    the requested window. A replay that does the same is what makes the cap
    visible to the client under test.
    """

    def __init__(self, rows: list[dict]) -> None:
        super().__init__()
        self.rows = sorted(rows, key=lambda r: (int(r["time"]), str(r["delta"]["coin"])))
        self.calls: list[tuple[int, int]] = []
        self.pages: list[list[dict]] = []

    def _post(self, body: dict) -> object:
        start = int(body["startTime"])
        end = int(body["endTime"])
        self.calls.append((start, end))
        selected = [r for r in self.rows if start <= int(r["time"]) <= end]
        page = selected[:FUNDING_ROW_CAP]
        self.pages.append(page)
        return page


def _row(time_ms: int, coin: str, usdc: float) -> dict:
    return {
        "time": time_ms,
        "delta": {"type": "funding", "coin": coin, "usdc": str(usdc), "szi": "1.0", "fundingRate": "0.0001"},
    }


def _load_capture() -> list[dict]:
    rows = json.loads((FIXTURES / "funding_7d.json").read_text())
    return sorted(rows, key=lambda r: (int(r["time"]), str(r["delta"]["coin"])))


def _capture_window(rows: list[dict]) -> tuple[int, int]:
    times = [int(r["time"]) for r in rows]
    return min(times), max(times)


def test_funding_does_not_double_count_shared_timestamps() -> None:
    rows: list[dict] = []
    for day in range(10):
        stamp = 1_700_000_000_000 + day * 86_400_000
        for coin in ("BTC", "ETH", "SOL"):
            rows.append(_row(stamp, coin, 10.0))

    api = FakeAPI(rows)
    result = api.funding("0xabc", 1_699_000_000_000, 1_700_900_000_000)

    assert len(result) == 30, "each (timestamp, coin) payment appears exactly once"
    total = sum(float(r["delta"]["usdc"]) for r in result)
    assert total == pytest.approx(300.0)


def test_funding_is_sorted_ascending() -> None:
    rows = [_row(1_700_000_200_000, "ETH", 1.0), _row(1_700_000_100_000, "BTC", 2.0)]
    api = FakeAPI(rows)
    result = api.funding("0xabc", 1_699_000_000_000, 1_701_000_000_000)
    times = [int(r["time"]) for r in result]
    assert times == sorted(times)


def test_funding_windows_do_not_overlap() -> None:
    api = FakeAPI([])
    api.funding("0xabc", 0, 30 * 86_400_000)
    for (start_a, end_a), (start_b, end_b) in zip(api.calls, api.calls[1:]):
        assert start_b == end_a + 1, "windows must be contiguous and disjoint"


def test_funding_empty_range_returns_empty() -> None:
    api = FakeAPI([_row(1_700_000_000_000, "BTC", 1.0)])
    assert api.funding("0xabc", 2_000_000_000_000, 2_000_000_000_001) == []


def test_funding_returns_every_payment_past_the_row_cap() -> None:
    """The 500-row cap must not truncate the result.

    The capture holds 6 129 payments over 168 hourly timestamps, so a single
    request can only ever return the oldest 500 of them.
    """
    rows = _load_capture()
    api = CappedAPI(rows)
    start, end = _capture_window(rows)

    result = api.funding(CAPTURE_ADDRESS, start, end)

    assert len(rows) == 6129
    assert len(result) == len(rows), "the cap must not silently truncate the history"
    assert {(int(r["time"]), r["delta"]["coin"]) for r in result} == {
        (int(r["time"]), r["delta"]["coin"]) for r in rows
    }, "every captured payment must be returned"
    assert len(result) == len({(int(r["time"]), r["delta"]["coin"]) for r in result}), "no duplicates"
    assert api.funding_caps == [], "no payment was lost, so no window was capped"


def test_funding_total_is_the_total_the_exchange_booked() -> None:
    rows = _load_capture()
    api = CappedAPI(rows)
    start, end = _capture_window(rows)

    result = api.funding(CAPTURE_ADDRESS, start, end)

    booked = sum(float(r["delta"]["usdc"]) for r in rows)
    assert booked == pytest.approx(930.695137)
    assert sum(float(r["delta"]["usdc"]) for r in result) == pytest.approx(booked)


def test_funding_resumes_at_the_last_returned_timestamp() -> None:
    """A page that stops inside a timestamp must be resumed, not skipped.

    Resuming at `last + 1` drops the payments that share the last timestamp,
    so the next request has to start at that timestamp again.
    """
    rows = _load_capture()
    api = CappedAPI(rows)
    start, end = _capture_window(rows)

    api.funding(CAPTURE_ADDRESS, start, end)

    assert len(api.pages) > 1, "the capture does not fit in one response"
    for (_, _), page, (next_start, _) in zip(api.calls, api.pages, api.calls[1:]):
        if len(page) != FUNDING_ROW_CAP:
            continue
        last = max(int(r["time"]) for r in page)
        assert next_start == last, "the next request must resume at the last timestamp returned"


def test_funding_records_a_timestamp_that_exceeds_the_cap() -> None:
    """More payments at one timestamp than the cap allows cannot be fetched.

    The loss must be recorded and warned about, never swallowed.
    """
    stamp = 1_700_000_000_000
    rows = [_row(stamp, f"COIN{index:03d}", 1.0) for index in range(600)]
    api = CappedAPI(rows)

    with pytest.warns(FundingWindowCapped):
        result = api.funding("0xabc", stamp, stamp)

    assert len(result) == FUNDING_ROW_CAP, "the endpoint can only return the cap's worth"
    assert api.funding_caps, "the loss must be recorded"
    assert api.funding_caps[0]["time"] == stamp
    assert api.funding_caps[0]["address"] == "0xabc"
