"""Tests for the Birdeye client against recorded live responses.

The fixtures under `tests/fixtures/` are verbatim captures from the public API.
They pin the request the client builds and the rows it returns without the
network. They are captures of one moment, so the tests assert on structure and
on the values that were captured, never on a live ranking.
"""

from __future__ import annotations

import email.message
import io
import json
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

import pytest

from hlscan import birdeye
from hlscan.birdeye import BASE, BirdeyeAPI, BirdeyeError

FIXTURES = Path(__file__).parent / "fixtures"
JUP = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN"
WALLET = "FkaLnX17cXZGyeu3kZGdHCNdFMJJzBrPPYVvd18B3MZp"


def _fixture(name: str) -> bytes:
    return (FIXTURES / name).read_bytes()


def _items(name: str) -> list[dict[str, Any]]:
    return json.loads(_fixture(name))["data"]["items"]


def _http_error(code: int, body: bytes = b"") -> urllib.error.HTTPError:
    return urllib.error.HTTPError(
        f"{BASE}/probe", code, "error", email.message.Message(), io.BytesIO(body)
    )


class FakeClock:
    """Stands in for the `time` module: it records sleeps and moves time on."""

    def __init__(self) -> None:
        self.now = 0.0
        self.sleeps: list[float] = []

    def monotonic(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.sleeps.append(seconds)
        self.now += seconds


class _Response:
    def __init__(self, body: bytes) -> None:
        self._body = body

    def read(self) -> bytes:
        return self._body

    def __enter__(self) -> _Response:
        return self

    def __exit__(self, *exc_info: object) -> None:
        return None


class _Transport:
    """Stands in for `urllib.request.urlopen`: it records requests and replays responses."""

    def __init__(self) -> None:
        self._responses: list[bytes | urllib.error.HTTPError] = []
        self.clock: FakeClock | None = None
        self.requests: list[urllib.request.Request] = []
        self.sent_at: list[float] = []

    def queue(self, *responses: bytes | urllib.error.HTTPError) -> None:
        self._responses.extend(responses)

    def __call__(self, request: urllib.request.Request, timeout: float | None = None) -> _Response:
        self.requests.append(request)
        self.sent_at.append(self.clock.now if self.clock is not None else 0.0)
        response = self._responses.pop(0)
        if isinstance(response, urllib.error.HTTPError):
            raise response
        return _Response(response)

    def sent_headers(self, index: int = 0) -> dict[str, str]:
        return {name.lower(): value for name, value in self.requests[index].header_items()}


@pytest.fixture
def transport(monkeypatch: pytest.MonkeyPatch) -> _Transport:
    fake = _Transport()
    monkeypatch.setattr(urllib.request, "urlopen", fake)
    return fake


@pytest.fixture
def clock(monkeypatch: pytest.MonkeyPatch) -> FakeClock:
    fake = FakeClock()
    monkeypatch.setattr(birdeye, "time", fake)
    return fake


def test_top_traders_request_and_items(transport: _Transport, tmp_path: Path) -> None:
    transport.queue(_fixture("birdeye_top_traders_jup.json"))

    items = BirdeyeAPI("test-key", raw_dir=tmp_path).top_traders(
        JUP, sort_by="realized_pnl", time_frame="24h", limit=10, min_trade=5
    )

    assert transport.requests[0].full_url == (
        f"{BASE}/defi/v2/tokens/top_traders"
        f"?address={JUP}&sort_by=realized_pnl&time_frame=24h&offset=0&limit=10&min_trade=5"
    )
    assert transport.sent_headers() == {
        "x-api-key": "test-key",
        "x-chain": "solana",
        "accept": "application/json",
    }
    assert items == _items("birdeye_top_traders_jup.json")
    assert [item["owner"] for item in items] == [
        "FkaLnX17cXZGyeu3kZGdHCNdFMJJzBrPPYVvd18B3MZp",
        "EYnzxBr42eQG9uPn2bqa18mFU5ViWeXRxjtfFboYFGNL",
        "9KGTbDVXG7rz8CsyzrqjYgN17XxeiQP85faTX3rtmmJT",
    ]


def test_chain_header_follows_the_constructor(transport: _Transport, tmp_path: Path) -> None:
    transport.queue(_fixture("birdeye_markets_jup.json"))

    BirdeyeAPI("test-key", chain="ethereum", raw_dir=tmp_path).markets(JUP)

    assert transport.sent_headers()["x-chain"] == "ethereum"


def test_markets_request_and_items(transport: _Transport, tmp_path: Path) -> None:
    transport.queue(_fixture("birdeye_markets_jup.json"))

    items = BirdeyeAPI("test-key", raw_dir=tmp_path).markets(JUP, sort_by="liquidity", limit=20)

    assert transport.requests[0].full_url == (
        f"{BASE}/defi/v2/markets?address={JUP}&sort_by=liquidity&sort_type=desc&limit=20"
    )
    assert items == _items("birdeye_markets_jup.json")
    assert {item["source"] for item in items} == {"Tesserav", "Scorch"}


def test_trader_txs_request_and_items(transport: _Transport, tmp_path: Path) -> None:
    transport.queue(_fixture("birdeye_trader_txs.json"))

    items = BirdeyeAPI("test-key", raw_dir=tmp_path).trader_txs(WALLET, limit=100, offset=0)

    assert transport.requests[0].full_url == (
        f"{BASE}/trader/txs/seek_by_time?address={WALLET}&offset=0&limit=100"
    )
    assert items == _items("birdeye_trader_txs.json")


def test_trader_txs_sends_the_time_bound_it_is_given(transport: _Transport, tmp_path: Path) -> None:
    transport.queue(_fixture("birdeye_trader_txs.json"), _fixture("birdeye_trader_txs.json"))
    client = BirdeyeAPI("test-key", raw_dir=tmp_path)

    client.trader_txs(WALLET, after_time=1797160000)
    client.trader_txs(WALLET, before_time=1797168325)

    assert "after_time=1797160000" in transport.requests[0].full_url
    assert "before_time" not in transport.requests[0].full_url
    assert "before_time=1797168325" in transport.requests[1].full_url
    assert "after_time" not in transport.requests[1].full_url


def test_key_is_read_from_the_environment_at_call_time(
    transport: _Transport, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("BIRDEYE_API_KEY", "env-key")
    transport.queue(_fixture("birdeye_markets_jup.json"))
    client = BirdeyeAPI(raw_dir=tmp_path)

    client.markets(JUP)

    assert transport.sent_headers()["x-api-key"] == "env-key"


def test_missing_key_raises_when_called_not_when_constructed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("BIRDEYE_API_KEY", raising=False)
    client = BirdeyeAPI(raw_dir=tmp_path)

    with pytest.raises(BirdeyeError, match="BIRDEYE_API_KEY"):
        client.markets(JUP)


def test_failed_payload_raises_with_its_message(transport: _Transport, tmp_path: Path) -> None:
    transport.queue(b'{"success":false,"message":"time_frame is invalid"}')

    with pytest.raises(BirdeyeError, match="time_frame is invalid"):
        BirdeyeAPI("test-key", raw_dir=tmp_path).top_traders(JUP, time_frame="1d")


def test_http_error_raises_with_the_api_message(transport: _Transport, tmp_path: Path) -> None:
    transport.queue(
        _http_error(
            401,
            b'{"success":false,"message":"Your API key lacks sufficient permissions '
            b'to access this resource."}',
        )
    )

    with pytest.raises(BirdeyeError, match="lacks sufficient permissions"):
        BirdeyeAPI("test-key", raw_dir=tmp_path).markets(JUP)
    assert len(transport.requests) == 1, "a permission error is not retried"


def test_rate_limit_is_retried_with_a_growing_wait(
    transport: _Transport, clock: FakeClock, tmp_path: Path
) -> None:
    transport.queue(_http_error(429), _http_error(429), _fixture("birdeye_top_traders_jup.json"))

    items = BirdeyeAPI("test-key", raw_dir=tmp_path).top_traders(JUP)

    assert items == _items("birdeye_top_traders_jup.json")
    assert len(transport.requests) == 3
    assert len(clock.sleeps) == 2
    assert clock.sleeps[1] > clock.sleeps[0], "a fixed step would walk into the same full budget"


def test_rate_limit_gives_up_after_the_last_attempt(
    transport: _Transport, clock: FakeClock, tmp_path: Path
) -> None:
    transport.queue(*(_http_error(429) for _ in range(4)))

    with pytest.raises(BirdeyeError, match="rate limited"):
        BirdeyeAPI("test-key", raw_dir=tmp_path).top_traders(JUP)
    assert len(transport.requests) == 4
    assert len(clock.sleeps) == 3


def test_client_waits_for_its_budget(transport: _Transport, clock: FakeClock, tmp_path: Path) -> None:
    transport.clock = clock
    transport.queue(*(_fixture("birdeye_markets_jup.json") for _ in range(3)))
    client = BirdeyeAPI("test-key", budget_per_min=2, raw_dir=tmp_path)

    for _ in range(3):
        client.markets(JUP)

    assert transport.sent_at[:2] == [0.0, 0.0], "the first two requests are inside the budget"
    assert transport.sent_at[2] >= 60.0, "the third waits for the next minute"


def test_raw_response_is_written_before_it_is_parsed(transport: _Transport, tmp_path: Path) -> None:
    body = b"<html>not the API</html>"
    transport.queue(body)
    raw_dir = tmp_path / "birdeye"

    with pytest.raises(BirdeyeError, match="not JSON"):
        BirdeyeAPI("test-key", raw_dir=raw_dir).markets(JUP)

    captures = list(raw_dir.iterdir())
    assert len(captures) == 1
    assert captures[0].read_bytes() == body


def test_capture_name_identifies_the_request_and_stays_in_the_directory(
    transport: _Transport, tmp_path: Path
) -> None:
    transport.queue(_fixture("birdeye_markets_jup.json"), _fixture("birdeye_markets_jup.json"))
    client = BirdeyeAPI("test-key", raw_dir=tmp_path)

    client.markets(JUP)
    client.markets("../../escape", sort_by="liquidity")

    captures = {path.name: path for path in tmp_path.iterdir()}
    assert f"markets_{JUP}_limit-20_sort_by-liquidity_sort_type-desc.json" in captures
    assert all(path.parent == tmp_path for path in captures.values())
    assert any(name.startswith("markets_.._.._escape_") for name in captures)
