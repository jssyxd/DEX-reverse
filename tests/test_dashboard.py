"""Tests for the self-contained HTML dashboard renderer."""

from __future__ import annotations

import json

from hlscan.dashboard import render_dashboard


def _bundle(address: str, label: str = "bot", **overrides) -> dict:
    bundle = {
        "address": address,
        "features": {
            "n_fills": 120,
            "n_trades": 30,
            "n_coins": 4,
            "active_days": 12,
            "win_rate": 0.55,
            "net_pnl": 1234.5,
            "median_hold_hours": 26.5,
            "fills_per_active_day": 10.0,
            "episode_win_rate": 0.6,
            "episode_profit_factor": 1.8,
            "gross_profit": 5000.0,
            "gross_loss": -3765.5,
        },
        "verdict": {
            "label": label,
            "bot_score": 80.0,
            "human_score": 20.0,
            "archetype": "trend follower",
            "confidence": 0.9,
            "reasons": ["slow fills", "long holds"],
        },
        "notes": ["note one"],
        "n_fills": 120,
        "n_trades": 30,
        "trades": [
            {
                "coin": "BTC",
                "side": "long",
                "open_time": 1700000000000,
                "close_time": 1700003600000,
                "open_px": 40000.0,
                "close_px": 41000.0,
                "size": 1.5,
                "closed_size": 1.5,
                "pnl": 1500.0,
                "fees": -12.0,
                "hold_seconds": 3600.0,
                "n_fills": 2,
                "mfe": 1600.0,
                "mae": -100.0,
                "fill_tids": [1, 2],
            }
        ],
    }
    bundle.update(overrides)
    return bundle


def _write(path, bundle: dict) -> None:
    path.write_text(json.dumps(bundle), encoding="utf-8")


def test_renders_two_wallets_and_escapes_script_tags(tmp_path) -> None:
    a = _bundle("0xaaaa", label="bot", notes=["<script>alert(1)</script>"])
    b = _bundle("0xbbbb", label="human")
    _write(tmp_path / "a.json", a)
    _write(tmp_path / "b.json", b)

    out = render_dashboard([tmp_path / "a.json", tmp_path / "b.json"], tmp_path / "dashboard.html")

    html = out.read_text(encoding="utf-8")
    assert out.exists()
    assert "0xaaaa" in html
    assert "0xbbbb" in html
    assert ">bot</span>" in html
    assert ">human</span>" in html
    assert "<script>alert(1)</script>" not in html
    assert "alert(1)" in html


def test_bundle_missing_every_optional_feature_renders(tmp_path) -> None:
    minimal = {
        "address": "0xccc",
        "features": {},
        "verdict": {
            "label": "hybrid",
            "bot_score": 50.0,
            "human_score": 50.0,
            "archetype": "mixed",
            "confidence": 0.5,
            "reasons": [],
        },
        "notes": [],
        "n_fills": 0,
        "n_trades": 0,
        "trades": [],
    }
    _write(tmp_path / "c.json", minimal)

    out = render_dashboard([tmp_path / "c.json"], tmp_path / "dashboard.html")

    html = out.read_text(encoding="utf-8")
    assert out.exists()
    assert "0xccc" in html
    assert '<td class="num">—</td>' in html


def test_none_and_nan_render_as_a_dash(tmp_path) -> None:
    b = _bundle("0xddd", label="bot")
    b["features"]["net_pnl"] = None
    b["verdict"]["confidence"] = float("nan")
    _write(tmp_path / "d.json", b)

    out = render_dashboard([tmp_path / "d.json"], tmp_path / "dashboard.html")

    html = out.read_text(encoding="utf-8")
    assert "None" not in html
    assert "nan" not in html
    assert '<td class="num">—</td>' in html
    assert '"net_pnl":null' in html
    assert '"confidence":null' in html
