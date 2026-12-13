"""Tests for what the classifier claims, and for what it refuses to claim.

Three defects are pinned here:

* **"No data" was scored as evidence.** The feature module reports the
  trade-derived statistics as 0.0 when there is nothing to measure, and the
  classifier read those zeros as measurements: a wallet with 2000 fills and
  no closed round trip was published as "hybrid / market_maker" at 64 %
  confidence, on the strength of a 0h hold time and a 0.0 size dispersion.
* **Every reason quoted the far end of its own ramp.** "size_cv=0.49 vs
  <=0.15" asserts a comparison the numbers contradict, and the
  "[evidence N%]" suffix does not repair it, because N% comes from the ramp
  and not from the claim.
* **The p90 estimator was not the same in both modules.** `features.py` uses
  numpy's linear interpolation; `classify.py` used a nearest-rank estimate of
  its own, so the two "p90"s meant different things.
"""

from __future__ import annotations

import re

import numpy as np
import pytest

from hlscan.classify import _decide_label, classify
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


def _trade(*, size: float = 10.0, pnl: float = 100.0, fees: float = -2.0) -> Trade:
    open_time = 1_700_000_000_000
    return Trade(
        coin="BTC",
        side="long",
        open_time=open_time,
        close_time=open_time + 24 * 3_600_000,
        open_px=100.0,
        close_px=110.0,
        size=size,
        closed_size=size,
        pnl=pnl,
        fees=fees,
        hold_seconds=24 * 3_600.0,
        n_fills=2,
        mfe=abs(pnl) * 1.5,
        mae=-abs(pnl) * 0.5,
    )


def _no_round_trip_wallet() -> FeatureSet:
    """The reviewer's live fixture shape: 2000 fills, no closed round trip.

    Every trade-derived statistic is the "no data" zero the feature module
    reports for a wallet that never closed a position.
    """
    return _features(
        n_fills=2_000,
        n_trades=0,
        n_coins=11,
        active_days=1,
        span_days=1.0,
        trades_per_active_day=0.0,
        fills_per_active_day=2_000.0,
        median_hold_hours=0.0,
        mean_hold_hours=0.0,
        p10_hold_hours=0.0,
        p90_hold_hours=0.0,
        long_trade_share=0.0,
        win_rate=0.0,
        profit_factor=0.0,
        expectancy_usd=0.0,
        total_pnl=0.0,
        total_fees=0.0,
        net_pnl=0.0,
        max_drawdown_usd=0.0,
        max_consecutive_losses=0,
        best_trade_usd=0.0,
        worst_trade_usd=0.0,
        hour_entropy=0.0,
        size_cv=0.0,
        pnl_kurtosis=0.0,
        bar_close_ratio=0.05,
        grid_spacing_cv=0.0,
        fill_interval_cv=0.5,
        coin_concentration=0.2,
    )


# --------------------------------------------------------------------------
# Finding 2: absence is not a measurement
# --------------------------------------------------------------------------


def test_a_wallet_without_round_trips_is_insufficient_data() -> None:
    """2000 fills and no closed round trip is not a behavioural verdict."""
    verdict = classify(_no_round_trip_wallet())

    assert verdict.label == "insufficient_data"
    assert verdict.archetype == "insufficient_data"
    assert verdict.bot_score == 0.0
    assert verdict.human_score == 0.0
    assert verdict.confidence <= 0.1


def test_a_wallet_without_round_trips_says_why() -> None:
    verdict = classify(_no_round_trip_wallet())

    joined = " ".join(verdict.reasons)
    assert "2000 fills" in joined
    assert "no position episode" in joined
    assert "cannot be measured" in joined


def test_a_wallet_that_never_closes_is_still_classified() -> None:
    """A long-horizon book has no round trip but does have episodes.

    Reading its episode hold and its episode sizes is what makes the
    wallets this project targets analysable at all.
    """
    verdict = classify(
        _features(
            n_fills=2_000,
            n_trades=0,
            n_episodes=6,
            n_closed_episodes=0,
            n_open_episodes=6,
            median_episode_hold_hours=720.0,
            min_episode_hold_hours=400.0,
            episode_win_rate=0.83,
            episode_profit_factor=2.4,
            episode_size_cv=0.4,
            fills_per_active_day=18.0,
        )
    )

    assert verdict.label != "insufficient_data"
    assert "insufficient" not in verdict.archetype


def test_the_no_data_sentinels_do_not_fire_as_evidence() -> None:
    """A 0h hold time and a 0.0 size dispersion are absences, not readings."""
    joined = " ".join(classify(_no_round_trip_wallet()).reasons)

    for absent in ("median_hold_hours", "size_cv", "hour_entropy", "trades_per_active_day"):
        assert absent not in joined, f"{absent} was read as a measurement"


def test_no_round_trips_means_no_market_maker_and_no_scalping_bot() -> None:
    verdict = classify(_no_round_trip_wallet())

    assert verdict.archetype != "market_maker"
    assert verdict.archetype != "scalping_bot"
    assert not any("market_maker" in reason for reason in verdict.reasons)


def test_a_handful_of_round_trips_is_not_a_measurement_either() -> None:
    """Three round trips give a size dispersion of exactly 0.0.

    One observation has a population deviation of zero, so a wallet with a
    handful of round trips must not publish that zero as a scripted book
    either.
    """
    verdict = classify(
        _features(
            n_fills=2_000,
            n_trades=3,
            trades_per_active_day=0.0,
            fills_per_active_day=2_000.0,
            median_hold_hours=0.0,
            size_cv=0.0,
            hour_entropy=0.0,
        )
    )

    joined = " ".join(verdict.reasons)
    for absent in ("median_hold_hours", "size_cv", "hour_entropy", "trades_per_active_day"):
        assert absent not in joined, f"{absent} was read as a measurement"
    assert verdict.archetype not in ("market_maker", "scalping_bot")
    # The fill rate is a real measurement, so it may still speak.
    assert "fills_per_active_day" in joined


# --------------------------------------------------------------------------
# Finding 3: a reason must state a comparison the value satisfies
# --------------------------------------------------------------------------

#: A comparison the reason claims *about a number*: "0.49 vs <=0.15".
_CLAIM = re.compile(r"(-?\d+(?:\.\d+)?)\s*(?:vs\.?\s*)?(>=|<=|>|<)\s*(-?\d+(?:\.\d+)?)")


def _assert_only_true_comparisons(reason: str) -> None:
    """Every comparison the reason claims about a number must hold."""
    for left, op, right in _CLAIM.findall(reason):
        left_value, right_value = float(left), float(right)
        holds = {
            "<=": left_value <= right_value,
            "<": left_value < right_value,
            ">=": left_value >= right_value,
            ">": left_value > right_value,
        }[op]
        assert holds, f"{reason!r} claims {left} {op} {right}, which is false"


def _interval_of(reason: str) -> str:
    """The part of the reason that states the ramp's two ends."""
    start = reason.index("(")
    return reason[start + 1 : reason.index(")", start)]


def _reason_for(verdict_reasons: tuple[str, ...], side: str, feature: str) -> str:
    prefix = f"{side}: {feature}="
    matches = [reason for reason in verdict_reasons if reason.startswith(prefix)]
    assert matches, f"no {side} reason for {feature}"
    return matches[0]


@pytest.mark.parametrize(
    ("side", "feature", "overrides", "full_bound", "none_bound"),
    [
        ("machine", "size_cv", {"size_cv": 0.49}, 0.15, 0.5),
        ("machine", "size_cv", {"size_cv": 0.16}, 0.15, 0.5),
        ("machine", "hour_entropy", {"hour_entropy": 3.05}, 4.0, 3.0),
        ("human", "hour_entropy", {"hour_entropy": 3.45}, 2.5, 3.5),
        ("machine", "bar_close_ratio", {"bar_close_ratio": 0.21}, 0.6, 0.2),
        ("machine", "fill_interval_cv", {"fill_interval_cv": 0.14}, 0.02, 0.15),
        ("machine", "coin_concentration", {"coin_concentration": 0.41}, 0.8, 0.4),
        ("machine", "pnl_kurtosis", {"pnl_kurtosis": 8.5}, 25.0, 8.0),
        ("human", "median_hold_hours", {"median_hold_hours": 2.1}, 12.0, 2.0),
    ],
)
def test_a_weak_signal_names_both_bounds_of_its_ramp(
    side: str,
    feature: str,
    overrides: dict[str, float],
    full_bound: float,
    none_bound: float,
) -> None:
    """The reason must state the interval the value falls in."""
    verdict = classify(_features(**overrides))
    reason = _reason_for(verdict.reasons, side, feature)

    interval = _interval_of(reason)
    assert f"{full_bound:g}" in interval, reason
    assert f"{none_bound:g}" in interval, reason
    # Both bounds are quoted as comparisons, so the reader can see which end
    # of the ramp each one is.
    assert re.search(rf"(?:<=|>=)\s*{full_bound:g}(?!\d)", interval), reason
    assert re.search(rf"(?:<=|>=)\s*{none_bound:g}(?!\d)", interval), reason


@pytest.mark.parametrize(
    "overrides",
    [
        {"size_cv": 0.49},
        {"size_cv": 0.16},
        {"hour_entropy": 3.05},
        {"bar_close_ratio": 0.21},
        {"fill_interval_cv": 0.14},
        {"coin_concentration": 0.41},
        {"pnl_kurtosis": 8.5},
        {"median_hold_hours": 2.1},
    ],
)
def test_a_reason_never_claims_a_comparison_the_value_fails(
    overrides: dict[str, float],
) -> None:
    """0.49 is not <=0.15, 3.05 is not >=4, 2.1 is not >=12."""
    verdict = classify(_features(**overrides))

    for reason in verdict.reasons:
        _assert_only_true_comparisons(reason)


def test_a_reason_says_how_far_into_the_ramp_the_value_lies() -> None:
    verdict = classify(_features(size_cv=0.49))

    reason = _reason_for(verdict.reasons, "machine", "size_cv")
    assert "3% of the way in" in reason


# --------------------------------------------------------------------------
# Finding 9: a tie is not evidence
# --------------------------------------------------------------------------


def test_an_exact_tie_is_a_hybrid() -> None:
    """Equal scores are a `hybrid`, not a coin flip in favour of a person."""
    assert _decide_label(60.0, 60.0) == "hybrid"
    assert _decide_label(55.0, 55.0) == "hybrid"
    assert _decide_label(41.0, 41.0) == "hybrid"
    assert _decide_label(0.0, 0.0) == "hybrid"


# --------------------------------------------------------------------------
# Finding 8: one p90
# --------------------------------------------------------------------------


def test_the_trade_size_tail_uses_the_numpy_linear_p90() -> None:
    """`features.py` and `classify.py` must mean the same by "p90"."""
    sizes = [1.0, 2.0, 3.0, 4.0, 100.0]
    trades = [_trade(size=size) for size in sizes]

    verdict = classify(_features(n_trades=len(trades)), trades)

    reason = next(r for r in verdict.reasons if "p90 trade size" in r)
    expected = float(np.percentile(np.asarray(sizes, dtype=float), 90))
    assert f"{expected:g}" in reason
    # numpy's linear interpolation gives 61.6 here; the nearest-rank estimate
    # this module used before gave 100.
    assert "61.6" in reason
