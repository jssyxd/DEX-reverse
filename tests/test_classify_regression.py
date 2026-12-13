"""Regression tests for the classifier's decisive-evidence rule.

The bug these pin: a wallet that prints hundreds of fills a day, with
evenly spaced add-on steps and soft style readings that also fit a person,
was labelled "human" while its own reasons said the fill rate ruled a person
out. The verdict contradicted its reasons.
"""

from __future__ import annotations

import pytest

from hlscan.classify import classify
from hlscan.types import FeatureSet, Trade

DAY_START_MS = 1_704_067_200_000


def _trade(*, size: float = 10.0, pnl: float = 100.0, hours: float = 2.0) -> Trade:
    return Trade(
        coin="BTC",
        side="long",
        open_time=DAY_START_MS,
        close_time=DAY_START_MS + int(hours * 3_600_000),
        open_px=100.0,
        close_px=110.0,
        size=size,
        closed_size=size,
        pnl=pnl,
        fees=-1.0,
        hold_seconds=hours * 3_600.0,
        n_fills=4,
        mfe=abs(pnl) * 1.5,
        mae=-abs(pnl) * 0.5,
    )


def _grid_bot_features() -> FeatureSet:
    """A real wallet's shape: 821 fills a day, perfectly spaced add-ons.

    The style readings (varied sizes, activity in a few hours, irregular
    spacing) are the ones that used to carry the wallet to "human".
    """
    return FeatureSet(
        address="0xgrid",
        n_fills=13_136,
        n_trades=11,
        n_coins=7,
        active_days=16,
        span_days=90.0,
        trades_per_active_day=0.69,
        fills_per_active_day=821.0,
        median_hold_hours=1.94,
        mean_hold_hours=1.9,
        p10_hold_hours=0.0,
        p90_hold_hours=341.0,
        long_trade_share=0.55,
        win_rate=0.455,
        profit_factor=0.41,
        expectancy_usd=-16_766.0,
        total_pnl=1_575_265.0,
        total_fees=12_141.0,
        net_pnl=1_587_407.0,
        max_drawdown_usd=264_707.0,
        max_consecutive_losses=3,
        best_trade_usd=127_550.0,
        worst_trade_usd=-264_707.0,
        funding_pnl=65_379.0,
        funding_share_of_pnl=0.042,
        hour_entropy=0.58,
        size_cv=1.40,
        pnl_kurtosis=3.0,
        bar_close_ratio=0.1,
        grid_spacing_cv=0.000684,
        fill_interval_cv=27.0,
        coin_concentration=0.582,
        # A grid bot places one order per add-on step and each step fills on
        # its own, so its orders are as many as its fills. The rate is read on
        # the days it traded, because the quiet days say nothing about how
        # fast it acted.
        n_orders=13_136,
        orders_per_active_day=821.0,
        orders_per_day=145.9,
    )


def test_a_confirmed_grid_is_not_called_human() -> None:
    """The verdict must not contradict its own reasons."""
    trades = [_trade(size=s, pnl=p) for s, p in
              [(10.0, 100.0), (12.0, 120.0), (90.0, -4_000.0), (11.0, 80.0)]]
    verdict = classify(_grid_bot_features(), trades)

    assert verdict.label == "bot"
    assert verdict.bot_score > verdict.human_score
    assert verdict.archetype == "grid_dca"


def test_the_order_rate_is_reported_as_decisive() -> None:
    """The decisive throughput evidence is orders, not fills.

    A fill is an execution, and one order can produce dozens of them, so the
    fill rate cannot carry a verdict on its own.
    """
    verdict = classify(_grid_bot_features(), [_trade()])

    assert any("no person places this many orders by hand" in r for r in verdict.reasons)
    assert any("decisive" in r for r in verdict.reasons)
    assert not any("no person executes this many fills by hand" in r for r in verdict.reasons)


def test_a_low_fill_rate_wallet_is_still_called_human() -> None:
    """The rule must not turn every quiet wallet into a bot."""
    features = FeatureSet(
        address="0xhuman",
        n_fills=110,
        n_trades=40,
        n_coins=2,
        active_days=30,
        span_days=30.0,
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
        funding_pnl=0.0,
        funding_share_of_pnl=0.0,
        hour_entropy=1.8,
        size_cv=0.95,
        pnl_kurtosis=4.0,
        bar_close_ratio=0.05,
        grid_spacing_cv=0.0,
        fill_interval_cv=1.4,
        coin_concentration=0.8,
        n_orders=0,
        orders_per_active_day=None,
    )

    verdict = classify(features)

    assert verdict.label == "human"
    assert verdict.human_score > verdict.bot_score


def test_an_unmeasurable_grid_feature_is_not_decisive() -> None:
    """A reported 0.0 grid spacing means "no grid found", not "perfect grid"."""
    features = FeatureSet(
        address="0xnogrid",
        n_fills=12_000,
        n_trades=600,
        n_coins=4,
        active_days=30,
        span_days=30.0,
        trades_per_active_day=20.0,
        fills_per_active_day=400.0,
        median_hold_hours=24.0,
        mean_hold_hours=30.0,
        p10_hold_hours=0.5,
        p90_hold_hours=90.0,
        long_trade_share=0.7,
        win_rate=0.5,
        profit_factor=1.2,
        expectancy_usd=10.0,
        total_pnl=6_000.0,
        total_fees=-1_000.0,
        net_pnl=5_000.0,
        max_drawdown_usd=2_000.0,
        max_consecutive_losses=4,
        best_trade_usd=900.0,
        worst_trade_usd=-700.0,
        funding_pnl=0.0,
        funding_share_of_pnl=0.0,
        hour_entropy=2.0,
        size_cv=0.8,
        pnl_kurtosis=8.0,
        bar_close_ratio=0.8,
        grid_spacing_cv=0.0,
        fill_interval_cv=0.01,
        coin_concentration=0.9,
        n_orders=0,
        orders_per_active_day=None,
    )

    verdict = classify(features)

    # No grid was found, so the grid rule must not fire. The wallet is still
    # bot-like on cadence and human-like on sizing, which is a hybrid.
    assert not any("evenly spaced" in r and "decisive" in r for r in verdict.reasons)
    assert verdict.label in ("bot", "hybrid")


def test_the_scores_stay_independent() -> None:
    """The brief requires the two scores to be separate confidences."""
    features = _grid_bot_features()
    verdict = classify(features, [_trade()])

    assert 0.0 <= verdict.bot_score <= 100.0
    assert 0.0 <= verdict.human_score <= 100.0
    assert verdict.bot_score + verdict.human_score != pytest.approx(100.0)
