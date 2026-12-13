"""Tests for the human-vs-machine classifier.

The feature sets are built by hand so that every verdict in the test suite is
attributable to the numbers that produced it. No network, no feature module:
`hlscan.classify` only speaks `FeatureSet` and `Trade`.
"""

from __future__ import annotations

import math

import pytest

from hlscan.classify import classify
from hlscan.types import FeatureSet, Trade


def _features(**overrides: object) -> FeatureSet:
    """A neutral, human-ish baseline; every field is explicit."""
    base: dict[str, object] = {
        "address": "0xtest",
        "n_fills": 200,
        "n_trades": 40,
        "n_coins": 5,
        "active_days": 30,
        "span_days": 30.0,
        "trades_per_active_day": 1.3,
        "fills_per_active_day": 6.7,
        "median_hold_hours": 24.0,
        "mean_hold_hours": 30.0,
        "p10_hold_hours": 2.0,
        "p90_hold_hours": 80.0,
        "long_trade_share": 0.8,
        "win_rate": 0.5,
        "profit_factor": 1.2,
        "expectancy_usd": 120.0,
        "total_pnl": 4_800.0,
        "total_fees": -300.0,
        "net_pnl": 4_500.0,
        "max_drawdown_usd": 900.0,
        "max_consecutive_losses": 3,
        "best_trade_usd": 1_500.0,
        "worst_trade_usd": -700.0,
        "funding_pnl": 0.0,
        "funding_share_of_pnl": 0.0,
        "hour_entropy": 2.2,
        "size_cv": 0.9,
        "pnl_kurtosis": 6.0,
        "bar_close_ratio": 0.1,
        "grid_spacing_cv": 0.0,
        "fill_interval_cv": 1.1,
        "coin_concentration": 0.45,
    }
    base.update(overrides)
    return FeatureSet(**base)  # type: ignore[arg-type]


def _bot_like(**overrides: object) -> FeatureSet:
    values: dict[str, object] = {
        "n_fills": 12_000,
        "n_trades": 600,
        "n_coins": 2,
        "active_days": 30,
        "trades_per_active_day": 20.0,
        "fills_per_active_day": 400.0,
        "median_hold_hours": 0.2,
        "mean_hold_hours": 0.25,
        "p10_hold_hours": 0.05,
        "p90_hold_hours": 0.6,
        "long_trade_share": 0.0,
        "win_rate": 0.52,
        "profit_factor": 1.1,
        "expectancy_usd": 3.0,
        "total_pnl": 1_800.0,
        "total_fees": -900.0,
        "net_pnl": 900.0,
        "max_drawdown_usd": 1_200.0,
        "max_consecutive_losses": 9,
        "best_trade_usd": 400.0,
        "worst_trade_usd": -250.0,
        "hour_entropy": 4.25,
        "size_cv": 0.05,
        "pnl_kurtosis": 30.0,
        "bar_close_ratio": 0.85,
        "grid_spacing_cv": 0.04,
        "fill_interval_cv": 0.01,
        "coin_concentration": 0.93,
    }
    values.update(overrides)
    return _features(**values)


def _human_like() -> FeatureSet:
    return _features(
        n_fills=110,
        n_trades=40,
        n_coins=2,
        active_days=30,
        trades_per_active_day=1.3,
        fills_per_active_day=3.7,
        median_hold_hours=48.0,
        mean_hold_hours=60.0,
        p10_hold_hours=6.0,
        p90_hold_hours=160.0,
        long_trade_share=0.9,
        win_rate=0.55,
        profit_factor=1.6,
        expectancy_usd=900.0,
        total_pnl=36_000.0,
        total_fees=-400.0,
        net_pnl=35_600.0,
        max_drawdown_usd=4_000.0,
        max_consecutive_losses=3,
        best_trade_usd=12_000.0,
        worst_trade_usd=-3_200.0,
        hour_entropy=1.8,
        size_cv=0.95,
        pnl_kurtosis=4.0,
        bar_close_ratio=0.05,
        grid_spacing_cv=0.0,
        fill_interval_cv=1.4,
        coin_concentration=0.8,
    )


def _hybrid() -> FeatureSet:
    """Machine cadence on top of human-scale holding times."""
    return _features(
        n_fills=9_000,
        n_trades=120,
        n_coins=3,
        active_days=30,
        trades_per_active_day=4.0,
        fills_per_active_day=300.0,
        median_hold_hours=12.0,
        mean_hold_hours=20.0,
        p10_hold_hours=0.5,
        p90_hold_hours=60.0,
        long_trade_share=0.5,
        win_rate=0.5,
        profit_factor=1.3,
        expectancy_usd=400.0,
        total_pnl=48_000.0,
        total_fees=-2_000.0,
        net_pnl=46_000.0,
        max_drawdown_usd=9_000.0,
        max_consecutive_losses=5,
        best_trade_usd=9_000.0,
        worst_trade_usd=-4_000.0,
        hour_entropy=3.2,
        size_cv=0.45,
        pnl_kurtosis=20.0,
        bar_close_ratio=0.7,
        grid_spacing_cv=0.0,
        fill_interval_cv=0.5,
        coin_concentration=0.75,
    )


def _trade(
    *,
    size: float = 10.0,
    pnl: float = 100.0,
    fees: float = -2.0,
    n_fills: int = 2,
    hours: float = 24.0,
    coin: str = "BTC",
) -> Trade:
    open_time = 1_700_000_000_000
    return Trade(
        coin=coin,
        side="long",
        open_time=open_time,
        close_time=open_time + int(hours * 3_600_000),
        open_px=100.0,
        close_px=110.0,
        size=size,
        closed_size=size,
        pnl=pnl,
        fees=fees,
        hold_seconds=hours * 3_600.0,
        n_fills=n_fills,
        mfe=abs(pnl) * 1.5,
        mae=-abs(pnl) * 0.5,
    )


def test_tiny_sample_is_insufficient_data() -> None:
    verdict = classify(_features(n_fills=3, n_trades=3))

    assert verdict.label == "insufficient_data"
    assert verdict.bot_score == 0.0
    assert verdict.human_score == 0.0
    assert verdict.confidence < 0.5
    assert verdict.reasons, "an insufficient verdict still explains itself"
    joined = " ".join(verdict.reasons)
    assert "3 trades" in joined and "3 fills" in joined


def test_one_side_of_the_sample_gate_is_enough() -> None:
    """Ten trades (or fifty fills) is enough to say something."""
    enough_trades = classify(_features(n_fills=3, n_trades=10))
    enough_fills = classify(_features(n_fills=50, n_trades=3))

    assert enough_trades.label != "insufficient_data"
    assert enough_fills.label != "insufficient_data"


def test_bot_like_wallet() -> None:
    verdict = classify(_bot_like())

    assert verdict.label == "bot"
    assert verdict.bot_score > verdict.human_score + 20.0
    assert verdict.bot_score >= 60.0
    # Every human-side signal is silent on this wallet: a machine cadence is
    # not a human routine, and a fast book is not a slow one.
    assert verdict.human_score < 30.0
    assert verdict.confidence > 0.5
    joined = " ".join(verdict.reasons)
    assert "fills_per_active_day" in joined
    assert "median_hold_hours" in joined
    assert "size_cv" in joined


def test_human_like_wallet() -> None:
    verdict = classify(_human_like())

    assert verdict.label == "human"
    assert verdict.human_score > verdict.bot_score + 20.0
    assert verdict.human_score >= 60.0
    assert verdict.bot_score < 30.0
    joined = " ".join(verdict.reasons)
    assert "median_hold_hours" in joined
    assert "trades_per_active_day" in joined
    assert "hour_entropy" in joined


def test_hybrid_wallet() -> None:
    verdict = classify(_hybrid())

    assert verdict.label == "hybrid"
    assert verdict.bot_score >= 40.0
    assert verdict.human_score >= 40.0
    assert abs(verdict.bot_score - verdict.human_score) < 20.0
    # A hybrid call hedges the bot/human axis, so it is never fully confident.
    assert verdict.confidence <= 0.80


def test_funding_dominated_wallet_is_funding_carry() -> None:
    verdict = classify(
        _features(
            n_fills=300,
            n_trades=60,
            n_coins=4,
            trades_per_active_day=2.0,
            fills_per_active_day=10.0,
            median_hold_hours=240.0,
            mean_hold_hours=300.0,
            p90_hold_hours=600.0,
            long_trade_share=1.0,
            total_pnl=48_000.0,
            funding_pnl=41_000.0,
            funding_share_of_pnl=0.85,
            hour_entropy=2.4,
            size_cv=0.6,
            fill_interval_cv=1.0,
            coin_concentration=0.55,
        )
    )

    assert verdict.archetype == "funding_carry"
    assert any("funding_carry" in reason for reason in verdict.reasons)


def test_negative_funding_share_is_not_funding_carry() -> None:
    verdict = classify(
        _features(
            n_trades=60,
            n_fills=300,
            funding_pnl=-5_000.0,
            funding_share_of_pnl=-0.85,
            median_hold_hours=240.0,
        )
    )

    assert verdict.archetype != "funding_carry"


def test_grid_archetype_needs_repeated_adds() -> None:
    trades = [
        _trade(size=10.0, n_fills=3),
        _trade(size=11.0, n_fills=3),
        _trade(size=9.0, n_fills=3),
        _trade(size=10.5, n_fills=2),
        _trade(size=10.2, n_fills=2),
    ]
    features = _features(
        n_fills=120,
        n_trades=60,
        active_days=30,
        trades_per_active_day=2.0,
        fills_per_active_day=4.0,
        median_hold_hours=6.0,
        hour_entropy=3.0,
        size_cv=0.3,
        bar_close_ratio=0.2,
        grid_spacing_cv=0.05,
        fill_interval_cv=0.6,
        coin_concentration=0.6,
    )

    assert classify(features, trades).archetype == "grid_dca"
    # Without the trade-level add-on evidence the same numbers stay unclassified.
    assert classify(features).archetype != "grid_dca"


def test_scalping_archetype() -> None:
    verdict = classify(
        _features(
            n_fills=1_200,
            n_trades=300,
            active_days=10,
            trades_per_active_day=30.0,
            fills_per_active_day=120.0,
            median_hold_hours=0.1,
            mean_hold_hours=0.12,
            p10_hold_hours=0.02,
            p90_hold_hours=0.3,
            long_trade_share=0.0,
            size_cv=0.35,
            hour_entropy=4.1,
            bar_close_ratio=0.7,
            grid_spacing_cv=0.0,
            fill_interval_cv=0.02,
            coin_concentration=0.7,
        )
    )

    assert verdict.label == "bot"
    assert verdict.archetype == "scalping_bot"


def test_trades_add_evidence_the_feature_set_cannot_carry() -> None:
    features = _human_like()
    trades = [
        _trade(size=10.0, pnl=100.0, fees=-2.0),
        _trade(size=12.0, pnl=120.0, fees=-2.0),
        _trade(size=90.0, pnl=-4_000.0, fees=-20.0),
        _trade(size=11.0, pnl=80.0, fees=-2.0),
    ]

    without = classify(features)
    with_trades = classify(features, trades)

    assert with_trades.human_score > without.human_score
    assert any("worst trade" in reason for reason in with_trades.reasons)
    assert any("p90 trade size" in reason for reason in with_trades.reasons)


def test_scores_and_confidence_stay_in_range() -> None:
    cases = [_bot_like(), _human_like(), _hybrid(), _features(n_fills=3, n_trades=3)]
    cases.append(
        _features(
            n_trades=60,
            n_fills=300,
            funding_share_of_pnl=0.85,
            funding_pnl=41_000.0,
            median_hold_hours=240.0,
        )
    )

    for features in cases:
        verdict = classify(features)
        assert 0.0 <= verdict.bot_score <= 100.0
        assert 0.0 <= verdict.human_score <= 100.0
        assert 0.0 <= verdict.confidence <= 1.0
        assert math.isfinite(verdict.bot_score)
        assert math.isfinite(verdict.human_score)
        assert math.isfinite(verdict.confidence)
        if verdict.label != "insufficient_data":
            assert verdict.reasons, "a real verdict must carry its evidence"


def test_scores_are_independent_not_a_split() -> None:
    """A wallet can be machine-like on cadence and human-like on sizing.

    The two scores are confidences in two different hypotheses, so both can
    be high at once and their sum can exceed 100.
    """
    verdict = classify(
        _features(
            n_fills=12_000,
            n_trades=600,
            n_coins=4,
            active_days=30,
            trades_per_active_day=20.0,
            fills_per_active_day=400.0,
            median_hold_hours=24.0,
            mean_hold_hours=30.0,
            p90_hold_hours=90.0,
            long_trade_share=0.7,
            hour_entropy=2.0,
            size_cv=0.8,
            pnl_kurtosis=8.0,
            bar_close_ratio=0.8,
            grid_spacing_cv=0.0,
            fill_interval_cv=0.01,
            coin_concentration=0.9,
        )
    )

    assert verdict.bot_score > 30.0
    assert verdict.human_score > 30.0
    assert verdict.bot_score + verdict.human_score > 100.0
    assert verdict.label == "hybrid"


def test_missing_features_do_not_produce_nan() -> None:
    verdict = classify(
        _bot_like(
            hour_entropy=float("nan"),
            size_cv=float("nan"),
            grid_spacing_cv=float("nan"),
            pnl_kurtosis=float("nan"),
            fill_interval_cv=float("nan"),
        )
    )

    assert math.isfinite(verdict.bot_score)
    assert math.isfinite(verdict.human_score)
    assert math.isfinite(verdict.confidence)
    assert 0.0 <= verdict.bot_score <= 100.0
    assert 0.0 <= verdict.human_score <= 100.0
    assert 0.0 <= verdict.confidence <= 1.0


def test_weak_evidence_yields_low_confidence() -> None:
    """A wallet that trips nothing deserves no confidence."""
    verdict = classify(
        _features(
            n_trades=12,
            n_fills=60,
            active_days=30,
            trades_per_active_day=0.4,
            fills_per_active_day=2.0,
            median_hold_hours=3.0,
            hour_entropy=3.0,
            size_cv=0.35,
            bar_close_ratio=0.15,
            grid_spacing_cv=0.0,
            fill_interval_cv=0.7,
            coin_concentration=0.45,
        )
    )

    assert verdict.confidence < 0.6


def test_a_high_order_rate_is_decisive() -> None:
    """Throughput is counted in orders, and a machine's order rate is decisive."""
    verdict = classify(
        _bot_like(n_orders=6_000, orders_per_day=200.0, orders_per_active_day=200.0)
    )

    assert any("no person places this many orders by hand" in r for r in verdict.reasons)
    assert any("[decisive]" in r for r in verdict.reasons)
    assert verdict.label == "bot"


def test_a_high_fill_rate_alone_is_no_longer_decisive() -> None:
    """A fill is an execution, so a fill rate cannot carry a verdict by itself."""
    verdict = classify(
        _features(
            n_fills=12_000,
            n_trades=40,
            fills_per_active_day=400.0,
            n_orders=0,
            orders_per_day=None,
            orders_per_active_day=None,
        )
    )

    assert not any("decisive" in reason for reason in verdict.reasons)
    # It keeps its place in the weighted rubric, where it is one signal of ten.
    assert any("fills_per_active_day" in reason for reason in verdict.reasons)


def test_the_order_rate_needs_an_order_count_behind_it() -> None:
    verdict = classify(_bot_like(n_orders=3, orders_per_day=250.0))

    assert not any("decisive" in reason for reason in verdict.reasons)


def test_the_whale_sweep_verdict_does_not_rest_on_fill_throughput() -> None:
    """2000 fills, 20 orders, 1016 hours: a person sweeping the book.

    This is the one case in this file that runs the real stages over a live
    capture, because the defect it pins lives in the hand-off between them:
    the wallet's fill rate is what a fill-based rule called decisive, and the
    order count is what says it is not.
    """
    import json
    from pathlib import Path

    from hlscan.api import HyperliquidAPI
    from hlscan.features import compute_features
    from hlscan.lifecycle import reconstruct

    raw = json.loads(
        (Path(__file__).parent / "fixtures" / "fills_whale_sweep.json").read_text()
    )
    fills = [HyperliquidAPI._to_fill(item) for item in raw]
    # `userFills` returns newest first, newest first inside a millisecond too.
    fills = [fill for _index, fill in sorted(enumerate(fills), key=lambda p: (p[1].time, -p[0]))]

    report = reconstruct(fills)
    trades = list(report.trades)
    features = compute_features(
        "0x15a4f009bb324a3fb9e36137136b201e3fe0dfdb",
        fills,
        trades,
        open_pnl=report.open_pnl,
        open_fees=report.open_fees,
        n_episodes=report.n_episodes,
        episodes=report.episodes,
        window_end=max(fill.time for fill in fills),
    )

    assert features.n_orders == 20
    assert features.orders_per_day == pytest.approx(0.4723, abs=1e-3)
    assert features.fills_per_active_day > 200.0

    verdict = classify(features, trades)

    assert not any("decisive" in reason for reason in verdict.reasons)
    assert not any("fills by hand" in reason for reason in verdict.reasons)
    assert verdict.label != "bot"
