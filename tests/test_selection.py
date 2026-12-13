"""Tests for the behavioural filter.

The filter decides which wallets are worth studying. Its edge cases matter
because a wrong "pass" puts a wallet on the copy list and a wrong "fail"
throws away the very population the project is looking for.
"""

from __future__ import annotations

import pytest

from hlscan.selection import SelectionConfig, apply_filters
from hlscan.types import FeatureSet, Verdict


def _features(**overrides: object) -> FeatureSet:
    """A wallet that passes every filter, unless a field is changed."""
    base: dict[str, object] = {
        "address": "0xtest",
        "n_fills": 500,
        "n_trades": 40,
        "n_coins": 3,
        "active_days": 30,
        "n_episodes": 40,
        "n_closed_episodes": 36,
        "n_open_episodes": 4,
        "median_episode_hold_hours": 24.0,
        "min_episode_hold_hours": 2.0,
        "max_episode_hold_hours": 80.0,
        "episode_win_rate": 0.6,
        "episode_profit_factor": 1.8,
        "episode_size_cv": 0.9,
        "span_days": 30.0,
        "trades_per_active_day": 1.3,
        "fills_per_active_day": 16.0,
        "median_hold_hours": 24.0,
        "mean_hold_hours": 30.0,
        "p10_hold_hours": 2.0,
        "p90_hold_hours": 80.0,
        "long_trade_share": 0.8,
        "win_rate": 0.6,
        "profit_factor": 1.8,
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
        "bar_close_ratio": 0.05,
        "grid_spacing_cv": 0.0,
        "fill_interval_cv": 1.4,
        "coin_concentration": 0.5,
        "open_episode_pnl": 0.0,
        "net_pnl_including_funding": 4_500.0,
    }
    base.update(overrides)
    return FeatureSet(**base)  # type: ignore[arg-type]


def _verdict(label: str = "bot") -> Verdict:
    return Verdict(
        address="0xtest",
        label=label,  # type: ignore[arg-type]
        bot_score=70.0,
        human_score=30.0,
        archetype="grid_dca",
        confidence=0.7,
        reasons=(),
    )


def test_a_clean_wallet_passes() -> None:
    result = apply_filters(_features(), _verdict())

    assert result.passed
    assert result.failures == ()


def test_a_wallet_with_no_fills_never_passes() -> None:
    """A closed-out wallet proves nothing and must not be reported."""
    result = apply_filters(_features(n_fills=0, n_trades=0, n_episodes=0), _verdict())

    assert not result.passed
    assert any("no fills" in failure for failure in result.failures)


def test_the_episode_floor_is_applied() -> None:
    result = apply_filters(
        _features(n_trades=2, n_episodes=3),
        _verdict(),
        SelectionConfig(min_episodes=20),
    )

    assert not result.passed
    assert any("episode" in failure for failure in result.failures)


def test_few_round_trips_do_not_fail_a_wallet_with_many_episodes() -> None:
    """A long-horizon wallet holds one position for weeks.

    It completes very few round trips in a window while running many
    episodes, and rejecting it for the round-trip count would throw away
    exactly the population this project targets.
    """
    result = apply_filters(
        _features(n_trades=3, n_episodes=40),
        _verdict(),
        SelectionConfig(min_trades=30, min_episodes=20),
    )

    assert result.passed
    assert not any("round trip" in failure for failure in result.failures)


def test_a_scalper_is_rejected() -> None:
    result = apply_filters(
        _features(median_hold_hours=0.1, median_episode_hold_hours=0.1),
        _verdict(),
        SelectionConfig(min_median_hold_hours=2.0),
    )

    assert not result.passed
    assert any("scalping" in failure for failure in result.failures)


def test_a_market_maker_is_rejected() -> None:
    result = apply_filters(
        _features(fills_per_active_day=900.0),
        _verdict(),
        SelectionConfig(max_fills_per_active_day=400.0),
    )

    assert not result.passed
    assert any("market-making" in failure for failure in result.failures)


def test_a_losing_wallet_is_rejected() -> None:
    result = apply_filters(
        _features(net_pnl=-500.0),
        _verdict(),
        SelectionConfig(min_net_pnl=0.0),
    )

    assert not result.passed
    assert any("not positive" in failure for failure in result.failures)


def test_a_drawdown_too_large_is_rejected() -> None:
    result = apply_filters(
        _features(max_drawdown_usd=4_000.0, net_pnl=4_500.0),
        _verdict(),
        SelectionConfig(max_drawdown_ratio=0.5),
    )

    assert not result.passed
    assert any("drawdown" in failure for failure in result.failures)


def test_the_funding_share_can_be_capped() -> None:
    result = apply_filters(
        _features(funding_share_of_pnl=0.9),
        _verdict(),
        SelectionConfig(max_funding_share=0.7),
    )

    assert not result.passed
    assert any("funding" in failure for failure in result.failures)


def test_the_reasons_name_what_passed() -> None:
    result = apply_filters(_features(), _verdict())

    assert result.reasons
    assert any("hold" in reason for reason in result.reasons)
