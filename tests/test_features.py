"""Tests for the behavioural fingerprint module.

The numbers asserted here are hand-computed, not recorded from a previous run,
so a change in the semantics of a feature shows up as a failing expectation
rather than as a silently different number.

The real-data test reconstructs the trades from the recorded fills with a
helper that lives in this file only: `hlscan.lifecycle` is a separate stage
and is deliberately not imported here.
"""

from __future__ import annotations

import json
import math
from collections import defaultdict
from dataclasses import fields
from pathlib import Path

import pytest

from hlscan.api import HyperliquidAPI
from hlscan.features import PROFIT_FACTOR_SENTINEL, compute_features
from hlscan.types import FeatureSet, Fill, Trade

FIXTURES = Path(__file__).parent / "fixtures"

# 2024-01-01T00:00:00Z in epoch milliseconds.
DAY_START_MS = 1_704_067_200_000
HOUR_MS = 3_600_000
# A 15-minute aligned instant (2024-01-01T00:00:00Z is itself aligned).
BAR_BASE_MS = DAY_START_MS


# ----------------------------------------------------------------------
# builders
# ----------------------------------------------------------------------


def _fill(
    *,
    coin: str = "BTC",
    px: float = 100.0,
    sz: float = 1.0,
    side: str = "B",
    time: int = DAY_START_MS,
    start_position: float = 0.0,
    dir: str = "Open Long",
    closed_pnl: float = 0.0,
    fee: float = 0.0,
    tid: int = 1,
) -> Fill:
    return Fill(
        coin=coin,
        px=px,
        sz=sz,
        side=side,
        time=time,
        start_position=start_position,
        dir=dir,
        closed_pnl=closed_pnl,
        fee=fee,
        hash="0x0",
        oid=1,
        crossed=False,
        fee_token="USDC",
        tid=tid,
    )


def _trade(
    *,
    coin: str = "BTC",
    side: str = "long",
    open_time: int = DAY_START_MS,
    close_time: int = DAY_START_MS + HOUR_MS,
    open_px: float = 100.0,
    close_px: float = 100.0,
    size: float = 1.0,
    closed_size: float = 1.0,
    pnl: float = 0.0,
    fees: float = 0.0,
    hold_seconds: float = 3600.0,
    n_fills: int = 2,
    fill_tids: tuple[int, ...] = (),
) -> Trade:
    return Trade(
        coin=coin,
        side=side,  # type: ignore[arg-type]
        open_time=open_time,
        close_time=close_time,
        open_px=open_px,
        close_px=close_px,
        size=size,
        closed_size=closed_size,
        pnl=pnl,
        fees=fees,
        hold_seconds=hold_seconds,
        n_fills=n_fills,
        mfe=0.0,
        mae=0.0,
        fill_tids=fill_tids,
    )


def _sign(value: float) -> int:
    if value > 0:
        return 1
    if value < 0:
        return -1
    return 0


def _reconstruct(fills: list[Fill]) -> tuple[list[Fill], list[tuple[Trade, list[Fill]]]]:
    """Rebuild position episodes from raw API fills.

    Two things the helper has to get right:

    * **Order.** The API returns newest first, and newest first inside one
      millisecond as well. The canonical ascending timeline is therefore
      `(time, -api_index)`; with that order the position chain holds with
      zero mismatches over the whole fixture.
    * **Granularity.** The wallet in the fixture never flattens a position
      inside the window, so a flat -> position -> flat round trip does not
      exist. An episode is the period the position stays on one side: it
      starts when the position opens or flips and ends when it closes, flips
      again, or the window ends.

    Mirrors what the lifecycle stage does, but lives in the test so this file
    does not depend on it.
    """
    by_coin: dict[str, list[tuple[int, Fill]]] = defaultdict(list)
    for index, fill in enumerate(fills):
        by_coin[fill.coin].append((index, fill))

    ordered: list[Fill] = []
    episodes: list[tuple[Trade, list[Fill]]] = []
    for coin, items in by_coin.items():
        items.sort(key=lambda item: (item[1].time, -item[0]))
        coin_fills = [fill for _index, fill in items]
        ordered.extend(coin_fills)

        # The position the wallet held before the first fill of the window.
        position = coin_fills[0].start_position
        members: list[Fill] = []
        episode_sign = 0
        episode_peak = 0.0
        for fill in coin_fills:
            delta = fill.delta
            if delta == 0.0:
                continue
            new_position = position + delta
            if not members:
                if new_position != 0.0:
                    members = [fill]
                    episode_sign = _sign(new_position)
                    episode_peak = abs(new_position)
                position = new_position
                continue
            members.append(fill)
            episode_peak = max(episode_peak, abs(new_position))
            flipped = _sign(new_position) != 0 and _sign(new_position) != episode_sign
            if new_position == 0.0 or flipped:
                episodes.append(
                    (_build_trade(coin, members, episode_sign, episode_peak), list(members))
                )
                # The fill that flipped the position closed the old episode
                # and opens the next one, so it is never counted twice.
                members = []
                episode_sign = 0
                episode_peak = 0.0
            position = new_position
        if members:
            episodes.append((_build_trade(coin, members, episode_sign, episode_peak), list(members)))
    return ordered, episodes


def _build_trade(coin: str, members: list[Fill], side_sign: int, peak: float) -> Trade:
    first, last = members[0], members[-1]
    side = "long" if side_sign > 0 else "short"
    # A fill reduces the position when it moves against the episode's side.
    reducing = [member for member in members if _sign(member.delta) != side_sign]
    return Trade(
        coin=coin,
        side=side,  # type: ignore[arg-type]
        open_time=first.time,
        close_time=last.time,
        open_px=first.px,
        close_px=last.px,
        size=peak,
        closed_size=sum(abs(member.delta) for member in reducing),
        pnl=sum(member.closed_pnl for member in members),
        fees=sum(member.fee for member in members),
        hold_seconds=(last.time - first.time) / 1000.0,
        n_fills=len(members),
        mfe=0.0,
        mae=0.0,
        fill_tids=tuple(member.tid for member in members),
    )


def _assert_all_finite(features: FeatureSet) -> None:
    for field in fields(features):
        value = getattr(features, field.name)
        if isinstance(value, float):
            assert math.isfinite(value), f"{field.name} is not finite: {value!r}"


# ----------------------------------------------------------------------
# empty and degenerate input
# ----------------------------------------------------------------------


def test_empty_input_is_all_zero() -> None:
    features = compute_features("0xabc", [], [], [])

    assert features.address == "0xabc"
    assert features.n_fills == 0
    assert features.n_trades == 0
    assert features.n_coins == 0
    assert features.active_days == 0
    assert features.span_days == 0.0
    assert features.trades_per_active_day == 0.0
    assert features.fills_per_active_day == 0.0
    assert features.median_hold_hours == 0.0
    assert features.mean_hold_hours == 0.0
    assert features.p10_hold_hours == 0.0
    assert features.p90_hold_hours == 0.0
    assert features.long_trade_share == 0.0
    assert features.win_rate == 0.0
    assert features.profit_factor == 0.0
    assert features.expectancy_usd == 0.0
    assert features.total_pnl == 0.0
    assert features.total_fees == 0.0
    assert features.net_pnl == 0.0
    assert features.max_drawdown_usd == 0.0
    assert features.max_consecutive_losses == 0
    assert features.best_trade_usd == 0.0
    assert features.worst_trade_usd == 0.0
    assert features.funding_pnl == 0.0
    assert features.funding_share_of_pnl == 0.0
    assert features.hour_entropy == 0.0
    assert features.size_cv == 0.0
    assert features.pnl_kurtosis == 0.0
    assert features.bar_close_ratio == 0.0
    assert features.grid_spacing_cv == 0.0
    assert features.fill_interval_cv == 0.0
    assert features.coin_concentration == 0.0
    _assert_all_finite(features)


def test_single_trade_has_zero_span() -> None:
    trade = _trade(pnl=10.0, fees=-1.0, hold_seconds=7200.0)
    features = compute_features("0xabc", [], [trade])

    assert features.n_trades == 1
    assert features.span_days == 0.0
    assert features.active_days == 1
    assert features.trades_per_active_day == 1.0
    assert features.fills_per_active_day == 0.0
    assert features.median_hold_hours == 2.0
    assert features.mean_hold_hours == 2.0
    _assert_all_finite(features)


# ----------------------------------------------------------------------
# performance, hand computed
# ----------------------------------------------------------------------


def _performance_trades() -> list[Trade]:
    """Four trades whose aggregates are known by hand.

    net_pnl per trade: +100, -40, -60, +20
    equity curve:      100,  60,   0,  20   -> drawdown 100
    loss streak:       win, loss, loss, win -> longest run 2
    """
    return [
        _trade(close_time=1_000, pnl=110.0, fees=-10.0, hold_seconds=60.0),
        _trade(close_time=2_000, pnl=-35.0, fees=-5.0, hold_seconds=120.0),
        _trade(close_time=3_000, pnl=-55.0, fees=-5.0, hold_seconds=180.0),
        _trade(close_time=4_000, pnl=25.0, fees=-5.0, hold_seconds=240.0),
    ]


def test_performance_against_hand_computed_values() -> None:
    trades = _performance_trades()
    fills = [
        _fill(time=1_000, closed_pnl=100.0, tid=1),
        _fill(time=2_000, closed_pnl=-40.0, tid=2),
        _fill(time=3_000, closed_pnl=-60.0, tid=3),
        _fill(time=4_000, closed_pnl=20.0, tid=4),
    ]
    features = compute_features("0xabc", fills, trades)

    assert features.n_trades == 4
    assert features.win_rate == pytest.approx(0.5)
    # gross win 120 / gross loss 100
    assert features.profit_factor == pytest.approx(1.2)
    # (100 - 40 - 60 + 20) / 4
    assert features.expectancy_usd == pytest.approx(5.0)
    assert features.total_pnl == pytest.approx(45.0)
    assert features.total_fees == pytest.approx(-25.0)
    assert features.net_pnl == pytest.approx(20.0)
    assert features.net_pnl == pytest.approx(features.total_pnl + features.total_fees)
    # equity 100, 60, 0, 20 against a running peak of 100
    assert features.max_drawdown_usd == pytest.approx(100.0)
    assert features.max_trade_drawdown_usd == pytest.approx(100.0)
    assert features.max_consecutive_losses == 2
    assert features.best_trade_usd == pytest.approx(100.0)
    assert features.worst_trade_usd == pytest.approx(-60.0)
    _assert_all_finite(features)


def test_drawdown_is_measured_from_a_flat_start() -> None:
    """A losing first trade draws down from 0, not from the first equity point."""
    fills = [
        _fill(time=1_000, closed_pnl=-50.0, tid=1),
        _fill(time=2_000, closed_pnl=10.0, tid=2),
    ]
    features = compute_features("0xabc", fills, [])
    assert features.max_drawdown_usd == pytest.approx(50.0)


def test_the_drawdown_is_read_from_the_fills_so_an_open_book_has_one() -> None:
    """A wallet that never closed a position still has a drawdown.

    Read from the closed round trips it would have none, and a drawdown of
    zero reads as a clean equity curve.
    """
    fills = [
        _fill(time=1_000, closed_pnl=100.0, tid=1),
        _fill(time=2_000, closed_pnl=-80.0, tid=2),
        _fill(time=3_000, closed_pnl=30.0, tid=3),
    ]
    features = compute_features("0xabc", fills, [])
    assert features.max_drawdown_usd == pytest.approx(80.0)


def test_consecutive_losses_break_on_a_winning_trade() -> None:
    trades = [
        _trade(close_time=1_000, pnl=-10.0, fees=0.0),
        _trade(close_time=2_000, pnl=-10.0, fees=0.0),
        _trade(close_time=3_000, pnl=5.0, fees=0.0),
        _trade(close_time=4_000, pnl=-10.0, fees=0.0),
    ]
    features = compute_features("0xabc", [], trades)
    assert features.max_consecutive_losses == 2


def test_profit_factor_sentinel_without_losers() -> None:
    trades = [_trade(pnl=10.0, fees=-1.0), _trade(pnl=20.0, fees=-2.0)]
    features = compute_features("0xabc", [], trades)

    assert features.profit_factor == PROFIT_FACTOR_SENTINEL
    assert math.isfinite(features.profit_factor)


def test_profit_factor_is_zero_without_trades() -> None:
    features = compute_features("0xabc", [], [])
    assert features.profit_factor == 0.0


def test_profit_factor_is_zero_without_winners() -> None:
    trades = [_trade(pnl=-10.0, fees=-1.0)]
    features = compute_features("0xabc", [], trades)
    assert features.profit_factor == pytest.approx(0.0)


# ----------------------------------------------------------------------
# funding decomposition
# ----------------------------------------------------------------------


def _funding(usdc: float, coin: str = "BTC") -> dict:
    return {
        "time": DAY_START_MS,
        "delta": {
            "type": "funding",
            "coin": coin,
            "usdc": usdc,
            "szi": -0.5,
            "fundingRate": 0.0001,
        },
    }


def test_funding_pnl_and_share() -> None:
    trades = [_trade(pnl=100.0, fees=-10.0)]
    features = compute_features("0xabc", [], trades, [_funding(12.5)])

    assert features.funding_pnl == pytest.approx(12.5)
    # 12.5 / |100|
    assert features.funding_share_of_pnl == pytest.approx(0.125)


def test_funding_share_can_be_negative_and_is_not_clamped() -> None:
    trades = [_trade(pnl=100.0, fees=-10.0)]
    features = compute_features("0xabc", [], trades, [_funding(-5.0)])

    assert features.funding_pnl == pytest.approx(-5.0)
    assert features.funding_share_of_pnl == pytest.approx(-0.05)


def test_funding_share_is_zero_without_pnl() -> None:
    features = compute_features("0xabc", [], [], [_funding(7.0)])
    assert features.funding_pnl == pytest.approx(7.0)
    assert features.funding_share_of_pnl == 0.0


def test_funding_records_sum_up() -> None:
    trades = [_trade(pnl=200.0, fees=0.0)]
    features = compute_features(
        "0xabc", [], trades, [_funding(10.0, "BTC"), _funding(-4.0, "ETH")]
    )

    assert features.funding_pnl == pytest.approx(6.0)
    assert features.funding_share_of_pnl == pytest.approx(0.03)


def test_funding_is_not_folded_into_net_pnl() -> None:
    """Funding is a different economic component and stays out of `net_pnl`."""
    trades = [_trade(pnl=100.0, fees=-10.0)]
    features = compute_features("0xabc", [], trades, [_funding(12.5)])

    assert features.net_pnl == pytest.approx(90.0)
    assert features.net_pnl_including_funding == pytest.approx(102.5)


def test_open_episode_pnl_is_reported_on_its_own() -> None:
    """The money booked on the open book is named, not hidden in a total."""
    features = compute_features("0xabc", [], [], open_pnl=40.0, open_fees=-1.0)

    assert features.open_episode_pnl == pytest.approx(40.0)
    # It is part of the trading result, which stays free of funding.
    assert features.net_pnl == pytest.approx(39.0)
    assert features.net_pnl_including_funding == pytest.approx(39.0)


# ----------------------------------------------------------------------
# fingerprints
# ----------------------------------------------------------------------


def test_hour_entropy_is_zero_when_every_trade_opens_in_one_hour() -> None:
    trades = [
        _trade(open_time=DAY_START_MS + 3 * HOUR_MS + index * 1000, close_time=DAY_START_MS + 4 * HOUR_MS)
        for index in range(5)
    ]
    features = compute_features("0xabc", [], trades)
    assert features.hour_entropy == pytest.approx(0.0)


def test_hour_entropy_is_one_when_openings_spread_over_all_24_hours() -> None:
    trades = [
        _trade(
            open_time=DAY_START_MS + hour * HOUR_MS,
            close_time=DAY_START_MS + hour * HOUR_MS + 60_000,
        )
        for hour in range(24)
    ]
    features = compute_features("0xabc", [], trades)
    assert features.hour_entropy == pytest.approx(1.0, abs=1e-9)


def test_bar_close_ratio_is_one_on_a_bar_close() -> None:
    fills = [
        _fill(time=BAR_BASE_MS + index * 900_000, tid=index)
        for index in range(10)
    ]
    features = compute_features("0xabc", fills, [])
    assert features.bar_close_ratio == pytest.approx(1.0)


def test_bar_close_ratio_is_zero_in_the_middle_of_an_hour() -> None:
    fills = [
        _fill(time=BAR_BASE_MS + 450_000 + index * 900_000, tid=index)
        for index in range(10)
    ]
    features = compute_features("0xabc", fills, [])
    assert features.bar_close_ratio == pytest.approx(0.0)


def test_bar_close_ratio_counts_only_the_fills_on_a_boundary() -> None:
    fills = [
        _fill(time=BAR_BASE_MS, tid=1),
        _fill(time=BAR_BASE_MS + 450_000, tid=2),
        _fill(time=BAR_BASE_MS + 900_000, tid=3),
        _fill(time=BAR_BASE_MS + 1_350_000, tid=4),
    ]
    features = compute_features("0xabc", fills, [])
    assert features.bar_close_ratio == pytest.approx(0.5)


def test_bar_close_window_is_after_the_boundary_only() -> None:
    """The window opens at the boundary, it does not straddle it.

    The hourly close is a multiple of the 15-minute one, so it is covered by
    the same test; there is no second, wider window.
    """
    fills = [
        # Exactly on the hourly close: also a 15-minute close.
        _fill(time=BAR_BASE_MS + 3_600_000, tid=1),
        # One millisecond BEFORE the next 15-minute close: not a hit.
        _fill(time=BAR_BASE_MS + 900_000 - 1, tid=2),
    ]
    features = compute_features("0xabc", fills, [])
    assert features.bar_close_ratio == pytest.approx(0.5)


def test_size_cv_is_zero_for_constant_sizes() -> None:
    trades = [_trade(size=2.0) for _ in range(4)]
    features = compute_features("0xabc", [], trades)
    assert features.size_cv == pytest.approx(0.0)


def test_size_cv_matches_std_over_mean() -> None:
    trades = [_trade(size=size) for size in (1.0, 2.0, 3.0, 4.0)]
    features = compute_features("0xabc", [], trades)
    # population std 1.118033988749895 / mean 2.5
    assert features.size_cv == pytest.approx(1.118033988749895 / 2.5)


def test_pnl_kurtosis_needs_four_trades() -> None:
    trades = [_trade(pnl=pnl, fees=0.0) for pnl in (1.0, -2.0, 3.0)]
    features = compute_features("0xabc", [], trades)
    assert features.pnl_kurtosis == 0.0


def test_pnl_kurtosis_is_negative_for_a_flat_distribution() -> None:
    trades = [_trade(pnl=pnl, fees=0.0) for pnl in (-1.0, 1.0, -1.0, 1.0, -1.0, 1.0)]
    features = compute_features("0xabc", [], trades)
    assert features.pnl_kurtosis < 0.0
    assert math.isfinite(features.pnl_kurtosis)


def test_grid_spacing_cv_is_low_for_evenly_spaced_adds() -> None:
    fills = [
        _fill(px=100.0, time=DAY_START_MS, tid=1, dir="Open Long"),
        _fill(px=110.0, time=DAY_START_MS + 1000, tid=2, dir="Open Long"),
        _fill(px=120.0, time=DAY_START_MS + 2000, tid=3, dir="Open Long"),
        _fill(
            px=120.0,
            time=DAY_START_MS + 3000,
            tid=4,
            dir="Close Long",
            side="A",
            start_position=3.0,
            closed_pnl=5.0,
        ),
    ]
    # The ladder is built from the fills the trade OWNS, so the trade has to
    # name them: a time window would pick up the neighbouring trade's fills.
    trade = _trade(
        open_time=DAY_START_MS,
        close_time=DAY_START_MS + 3000,
        pnl=5.0,
        n_fills=4,
        hold_seconds=3.0,
        fill_tids=(1, 2, 3, 4),
    )
    features = compute_features("0xabc", fills, [trade])
    # ratios 1.1 and 1.0909..., the spread is tiny
    assert 0.0 < features.grid_spacing_cv < 0.01


def test_grid_spacing_cv_is_zero_without_adding_fills() -> None:
    fills = [
        _fill(px=100.0, time=DAY_START_MS, tid=1, dir="Open Long"),
        _fill(
            px=101.0,
            time=DAY_START_MS + 1000,
            tid=2,
            dir="Close Long",
            side="A",
            start_position=1.0,
        ),
    ]
    trade = _trade(
        open_time=DAY_START_MS,
        close_time=DAY_START_MS + 1000,
        n_fills=2,
        fill_tids=(1, 2),
    )
    features = compute_features("0xabc", fills, [trade])
    assert features.grid_spacing_cv == 0.0


def test_grid_spacing_cv_ignores_fills_the_trade_does_not_own() -> None:
    """A fill of another trade in the same window is not part of the ladder.

    The closing fill of the previous trade can share the millisecond of this
    trade's opening fill. It is not in the trade, so it cannot be in the
    ladder.
    """
    fills = [
        # The previous trade closes here, in the very millisecond the next
        # trade opens.
        _fill(px=90.0, time=DAY_START_MS, tid=1, dir="Close Short", side="B"),
        _fill(px=100.0, time=DAY_START_MS, tid=2, dir="Open Long"),
        _fill(px=110.0, time=DAY_START_MS + 1000, tid=3, dir="Open Long"),
        _fill(px=120.0, time=DAY_START_MS + 2000, tid=4, dir="Open Long"),
    ]
    trade = _trade(
        open_time=DAY_START_MS,
        close_time=DAY_START_MS + 2000,
        n_fills=3,
        fill_tids=(2, 3, 4),
    )
    features = compute_features("0xabc", fills, [trade])
    # ratios 1.1 and 1.0909...: the price of the foreign close is not in it
    assert features.grid_spacing_cv == pytest.approx(0.004149377593361073)


def test_coin_concentration_is_one_for_a_single_coin() -> None:
    fills = [
        _fill(coin="BTC", px=100.0, sz=1.0, time=DAY_START_MS, tid=1),
        _fill(coin="BTC", px=200.0, sz=2.0, time=DAY_START_MS + 1000, tid=2),
    ]
    features = compute_features("0xabc", fills, [])
    assert features.coin_concentration == pytest.approx(1.0)


def test_coin_concentration_splits_between_coins() -> None:
    fills = [
        _fill(coin="BTC", px=100.0, sz=1.0, time=DAY_START_MS, tid=1),
        _fill(coin="ETH", px=100.0, sz=1.0, time=DAY_START_MS + 1000, tid=2),
    ]
    features = compute_features("0xabc", fills, [])
    assert features.coin_concentration == pytest.approx(0.5)


def test_fill_interval_cv_is_low_for_metronomic_fills() -> None:
    fills = [
        _fill(coin="BTC", time=DAY_START_MS + index * 1000, tid=index) for index in range(10)
    ]
    features = compute_features("0xabc", fills, [])
    assert features.fill_interval_cv == pytest.approx(0.0)


def test_fill_interval_cv_is_high_for_irregular_fills() -> None:
    offsets = [0, 1_000, 5_000, 40_000, 41_000, 200_000]
    fills = [
        _fill(coin="BTC", time=DAY_START_MS + offset, tid=index)
        for index, offset in enumerate(offsets)
    ]
    features = compute_features("0xabc", fills, [])
    assert features.fill_interval_cv > 0.5


def test_long_trade_share_and_activity_counts() -> None:
    trades = [
        _trade(side="long", coin="BTC", open_time=DAY_START_MS, close_time=DAY_START_MS + 1000),
        _trade(side="short", coin="ETH", open_time=DAY_START_MS + HOUR_MS, close_time=DAY_START_MS + 2000),
        _trade(
            side="long",
            coin="BTC",
            open_time=DAY_START_MS + 24 * HOUR_MS,
            close_time=DAY_START_MS + 24 * HOUR_MS + 2500,
        ),
    ]
    fills = [
        _fill(coin="BTC", time=DAY_START_MS, tid=1),
        _fill(coin="ETH", time=DAY_START_MS + HOUR_MS, tid=2),
        _fill(coin="BTC", time=DAY_START_MS + 24 * HOUR_MS, tid=3),
    ]
    features = compute_features("0xabc", fills, trades)

    assert features.n_trades == 3
    assert features.n_fills == 3
    assert features.n_coins == 2
    assert features.active_days == 2
    assert features.long_trade_share == pytest.approx(2 / 3)
    assert features.trades_per_active_day == pytest.approx(1.5)
    assert features.fills_per_active_day == pytest.approx(1.5)
    # first open to last close: one day plus the 2.5 s the last trade stayed open
    assert features.span_days == pytest.approx((24 * HOUR_MS + 2500) / 86_400_000)


# ----------------------------------------------------------------------
# real data
# ----------------------------------------------------------------------


def _load_fixture_fills() -> list[Fill]:
    raw = json.loads((FIXTURES / "fills_bobbybigsize.json").read_text())
    return [HyperliquidAPI._to_fill(item) for item in raw]


def test_real_fixture_features_are_finite_and_consistent() -> None:
    fills = _load_fixture_fills()
    ordered, reconstructed = _reconstruct(fills)
    trades = [trade for trade, _members in reconstructed]

    assert trades, "the fixture should reconstruct at least one round trip"

    features = compute_features("0xfixture", ordered, trades)

    _assert_all_finite(features)

    # counts
    assert features.n_fills == len(fills)
    assert features.n_trades == len(trades)
    assert features.n_coins == len({fill.coin for fill in fills if fill.delta != 0.0})
    assert features.active_days >= 1

    # rates
    winners = sum(1 for trade in trades if trade.net_pnl > 0)
    assert features.win_rate == pytest.approx(winners / len(trades))
    assert features.trades_per_active_day == pytest.approx(len(trades) / features.active_days)
    assert features.fills_per_active_day == pytest.approx(len(fills) / features.active_days)

    # money
    assert features.total_pnl == pytest.approx(sum(trade.pnl for trade in trades))
    assert features.net_pnl == pytest.approx(sum(trade.net_pnl for trade in trades))
    assert features.net_pnl == pytest.approx(features.total_pnl + features.total_fees)
    assert features.expectancy_usd == pytest.approx(features.net_pnl / len(trades))
    assert features.best_trade_usd == pytest.approx(max(trade.net_pnl for trade in trades))
    assert features.worst_trade_usd == pytest.approx(min(trade.net_pnl for trade in trades))

    # fees come from the trades, which are a subset of the fills
    assert all(fill.fee <= 0.0 for fill in fills), "fees are costs"
    member_fees = sum(member.fee for _trade, members in reconstructed for member in members)
    assert features.total_fees == pytest.approx(member_fees)
    assert features.total_fees >= sum(fill.fee for fill in fills) - 1e-9

    # drawdown never exceeds the total money made and lost
    assert features.max_drawdown_usd >= 0.0
    assert features.max_drawdown_usd <= sum(abs(trade.net_pnl) for trade in trades) + 1e-9
    assert 0 <= features.max_consecutive_losses <= len(trades)

    # fingerprints stay inside their documented ranges
    assert 0.0 <= features.hour_entropy <= 1.0
    assert 0.0 <= features.bar_close_ratio <= 1.0
    assert 0.0 <= features.coin_concentration <= 1.0
    assert features.size_cv >= 0.0
    assert features.grid_spacing_cv >= 0.0
    assert features.fill_interval_cv >= 0.0
    assert features.p10_hold_hours <= features.median_hold_hours <= features.p90_hold_hours

    # no funding was fetched for the fixture, so the decomposition is neutral
    assert features.funding_pnl == 0.0
    assert features.funding_share_of_pnl == 0.0


def test_real_fixture_funding_shifts_the_decomposition() -> None:
    fills = _load_fixture_fills()
    ordered, reconstructed = _reconstruct(fills)
    trades = [trade for trade, _members in reconstructed]
    gross = sum(trade.pnl for trade in trades)

    features = compute_features("0xfixture", ordered, trades, [_funding(gross / 2.0)])

    assert features.funding_pnl == pytest.approx(gross / 2.0)
    if gross != 0.0:
        # funding_pnl / |total_pnl|, sign carried by the gross PnL
        assert features.funding_share_of_pnl == pytest.approx(0.5 * math.copysign(1.0, gross))
    else:
        assert features.funding_share_of_pnl == 0.0


# ----------------------------------------------------------------------
# order-level activity
# ----------------------------------------------------------------------


def _order_fill(
    *,
    oid: int,
    time: int,
    px: float = 100.0,
    sz: float = 1.0,
    crossed: bool = True,
    tid: int = 1,
    cloid: str | None = None,
    twap_id: str | None = None,
) -> Fill:
    return Fill(
        coin="BTC",
        px=px,
        sz=sz,
        side="B",
        time=time,
        start_position=0.0,
        dir="Open Long",
        closed_pnl=0.0,
        fee=0.0,
        hash="0x0",
        oid=oid,
        crossed=crossed,
        fee_token="USDC",
        tid=tid,
        cloid=cloid,
        twap_id=twap_id,
    )


def _day(index: int) -> int:
    return DAY_START_MS + index * 24 * HOUR_MS


def test_order_level_features_are_measured_over_orders_not_fills() -> None:
    """One sweeping order is one decision, however many fills it produced."""
    fills = [
        _order_fill(oid=1, time=_day(0), sz=1.0, crossed=False, tid=1),
        _order_fill(oid=1, time=_day(0), sz=1.0, crossed=False, tid=2),
        _order_fill(oid=2, time=_day(1), sz=2.0, tid=3, cloid="0xabc"),
        _order_fill(oid=3, time=_day(2), sz=4.0, tid=4, twap_id="7"),
    ]

    features = compute_features("0xabc", fills, [])

    assert features.n_orders == 3
    # three orders over a two-day span
    assert features.orders_per_day == pytest.approx(1.5)
    # gaps of exactly one day: no dispersion at all
    assert features.order_interval_cv == pytest.approx(0.0)
    # notionals 200, 200, 400: population std 94.28 over a mean of 266.67
    assert features.order_notional_cv == pytest.approx(0.35355, abs=1e-4)
    assert features.cloid_ratio == pytest.approx(1 / 3)
    assert features.twap_ratio == pytest.approx(1 / 3)
    # only the order whose every fill rested is a maker order
    assert features.maker_ratio == pytest.approx(1 / 3)
    assert features.freq_tier == "LFT"


def test_a_span_shorter_than_a_day_counts_as_one_day() -> None:
    fills = [
        _order_fill(oid=1, time=DAY_START_MS, tid=1),
        _order_fill(oid=2, time=DAY_START_MS + HOUR_MS, tid=2),
    ]

    features = compute_features("0xabc", fills, [])

    assert features.orders_per_day == pytest.approx(2.0)


def test_order_dispersions_need_a_sample() -> None:
    one = compute_features("0xabc", [_order_fill(oid=1, time=DAY_START_MS)], [])
    two = compute_features(
        "0xabc",
        [
            _order_fill(oid=1, time=DAY_START_MS, tid=1),
            _order_fill(oid=2, time=DAY_START_MS + HOUR_MS, tid=2),
        ],
        [],
    )

    assert one.order_notional_cv is None
    assert one.order_interval_cv is None
    assert two.order_notional_cv == pytest.approx(0.0)
    assert two.order_interval_cv is None


def test_no_orders_leaves_every_order_feature_unknown() -> None:
    features = compute_features("0xabc", [], [])

    assert features.n_orders == 0
    assert features.orders_per_day is None
    assert features.order_interval_cv is None
    assert features.order_notional_cv is None
    assert features.cloid_ratio is None
    assert features.twap_ratio is None
    assert features.maker_ratio is None
    assert features.freq_tier == "unknown"


def test_freq_tier_is_mft_at_twenty_orders_a_day() -> None:
    fills = [
        _order_fill(oid=index, time=DAY_START_MS + index * 60_000, tid=index)
        for index in range(20)
    ]

    assert compute_features("0xabc", fills, []).freq_tier == "MFT"


def test_freq_tier_is_mft_on_a_moderate_rate_with_a_short_hold() -> None:
    """Twelve orders a day is MFT only when the wallet holds for under a day."""
    fills = [
        _order_fill(oid=index, time=DAY_START_MS + index * 60_000, tid=index)
        for index in range(12)
    ]
    # The span is under a day, so twelve orders read as twelve a day.
    short_hold = [_trade(hold_seconds=6 * 3600.0)]
    long_hold = [_trade(hold_seconds=48 * 3600.0)]

    assert compute_features("0xabc", fills, short_hold).freq_tier == "MFT"
    assert compute_features("0xabc", fills, long_hold).freq_tier == "LFT"
    # With no closed round trip the hold time is unavailable, so the second
    # MFT condition cannot be applied at all.
    assert compute_features("0xabc", fills, []).freq_tier == "LFT"


def test_freq_tier_is_hft_at_two_thousand_orders_a_day() -> None:
    fills = [
        _order_fill(oid=index, time=DAY_START_MS + index * 1_800, tid=index)
        for index in range(2_000)
    ]

    assert compute_features("0xabc", fills, []).freq_tier == "HFT"


def test_freq_tier_is_uhft_on_a_sub_second_median_gap() -> None:
    fills = [
        _order_fill(oid=index, time=DAY_START_MS + index * 500, tid=index)
        for index in range(100)
    ]

    features = compute_features("0xabc", fills, [])

    assert features.freq_tier == "UHFT"
    assert features.orders_per_day == pytest.approx(100.0)


def test_freq_tier_is_uhft_on_the_order_rate_alone() -> None:
    # A gap of 0.85s is above the sub-second branch, so only the rate speaks.
    fills = [
        _order_fill(oid=index, time=DAY_START_MS + index * 850, tid=index)
        for index in range(100_001)
    ]

    assert compute_features("0xabc", fills, []).freq_tier == "UHFT"


def test_the_whale_sweep_fixture_is_twenty_orders_in_forty_two_days() -> None:
    """2000 fills, 20 orders: the fill count is not the wallet's activity.

    The wallet placed 20 orders over 1016 hours. That is 0.47 orders a day;
    0.02 is the same 20 orders per HOUR, which is what a fill-rate screen
    reads as a machine.
    """
    raw = json.loads((FIXTURES / "fills_whale_sweep.json").read_text())
    fills = [HyperliquidAPI._to_fill(item) for item in raw]

    features = compute_features("0xwhale", fills, [])

    assert features.n_orders == 20
    assert features.orders_per_day == pytest.approx(0.4723, abs=1e-3)
    assert features.orders_per_day / 24.0 == pytest.approx(0.0197, abs=1e-3)
    assert features.freq_tier == "LFT"
    assert features.cloid_ratio == 0.0
    assert features.twap_ratio == 0.0
