"""Tests for the scan command's address handling.

The screen limit used to be applied before the `--addresses` filter, so an
address that passed screening but ranked below `--limit` was unreachable: the
command printed "no candidate matched the requested addresses" and exited 1
for a wallet it had just screened successfully.
"""

from __future__ import annotations

from pathlib import Path

import pytest

from hlscan import cli


def _row(address: str, *, all_time: float, month: float, value: float = 1_000_000.0) -> dict:
    """One leaderboard row. The screen needs all four windows present."""
    return {
        "ethAddress": address,
        "accountValue": str(value),
        "displayName": None,
        "prize": "0",
        "windowPerformances": [
            ["day", {"pnl": "1000", "roi": "0.01", "vlm": "10000"}],
            ["week", {"pnl": "1000", "roi": "0.01", "vlm": "10000"}],
            ["month", {"pnl": str(month), "roi": "0.2", "vlm": str(value * 2)}],
            ["allTime", {"pnl": str(all_time), "roi": "0.5", "vlm": str(value * 10)}],
        ],
    }


def _payload(addresses: list[str]) -> dict:
    """Rows that all pass screening; the score falls with the index.

    The score grows with the all-time PnL, so the last address ranks last.
    """
    rows = []
    for index, address in enumerate(addresses):
        rows.append(
            _row(
                address,
                all_time=12_000_000 - index * 1_000_000,
                month=1_200_000 - index * 50_000,
            )
        )
    return {"leaderboardRows": rows}


class FakeAPI:
    """Stands in for the API client; it only serves the leaderboard."""

    def __init__(self, payload: dict) -> None:
        self.payload = payload

    def leaderboard(self, cache_path: Path | None = None, **kwargs: object) -> dict:
        return self.payload


def _run_scan(monkeypatch: pytest.MonkeyPatch, payload: dict, argv: list[str]) -> tuple[int, list]:
    """Run `hlscan scan` against a fake leaderboard. Returns (exit code, analysed)."""
    analysed: list[list] = []

    monkeypatch.setattr(cli, "HyperliquidAPI", lambda *a, **k: FakeAPI(payload))

    def fake_analyse(api: object, candidates: list, **kwargs: object) -> list:
        analysed.append(list(candidates))
        return []

    monkeypatch.setattr(cli, "analyse_candidates", fake_analyse)
    return cli.main(argv), analysed


def _addresses(count: int) -> list[str]:
    return [f"0x{index:040x}" for index in range(count)]


def test_address_below_the_limit_is_still_analysed(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    addresses = _addresses(12)
    target = addresses[-1]
    payload = _payload(addresses)

    code, analysed = _run_scan(
        monkeypatch,
        payload,
        ["scan", "--addresses", target, "--limit", "3", "--cache", str(tmp_path / "lb.json")],
    )

    assert code == 0
    assert analysed, "the requested address must reach the analysis stage"
    assert [candidate.address for candidate in analysed[0]] == [target]


def test_every_requested_address_is_analysed(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    addresses = _addresses(12)
    wanted = [addresses[-1], addresses[-3]]
    payload = _payload(addresses)

    code, analysed = _run_scan(
        monkeypatch,
        payload,
        ["scan", "--addresses", *wanted, "--limit", "1", "--cache", str(tmp_path / "lb.json")],
    )

    assert code == 0
    assert {candidate.address for candidate in analysed[0]} == set(wanted)


def test_address_that_fails_screening_is_reported(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    poor = "0x" + "2" * 40
    payload = {
        "leaderboardRows": [
            _row("0x" + "1" * 40, all_time=12_000_000, month=1_200_000),
            _row(poor, all_time=100, month=100),
        ]
    }

    code, analysed = _run_scan(
        monkeypatch,
        payload,
        ["scan", "--addresses", poor, "--limit", "10", "--cache", str(tmp_path / "lb.json")],
    )

    assert code == 1
    assert "did not pass screening" in capsys.readouterr().err
    assert not analysed


def test_address_outside_the_leaderboard_is_reported(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    stranger = "0x" + "9" * 40
    payload = _payload(_addresses(3))

    code, _ = _run_scan(
        monkeypatch,
        payload,
        ["scan", "--addresses", stranger, "--cache", str(tmp_path / "lb.json")],
    )

    assert code == 1
    assert "is not in the leaderboard" in capsys.readouterr().err


def test_limit_still_applies_without_addresses(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    payload = _payload(_addresses(12))

    code, analysed = _run_scan(
        monkeypatch, payload, ["scan", "--limit", "3", "--cache", str(tmp_path / "lb.json")]
    )

    assert code == 0
    assert len(analysed[0]) == 3
