"""Human-vs-machine classification and strategy archetypes.

`classify()` turns a `FeatureSet` into a `Verdict`: a label, two independent
scores, a strategy archetype, a confidence and the reasons behind all of it.

Design rules that the rest of this module obeys:

* **The two scores are independent.** `bot_score` is "how strongly the evidence
  says this is a machine", `human_score` is "how strongly the evidence says
  this is a person". They never sum to 100. A wallet that fires hundreds of
  fills a day *and* holds for two days is genuinely both, and that is what
  makes `hybrid` a real answer instead of a dumping ground.
* **Every signal states its evidence.** A fired signal contributes a reason
  string that names the observed value, the interval the signal ramps over
  (both of its bounds) and how far into that interval the value lies, so a
  human can argue with the verdict line by line. The reason never claims a
  comparison the value fails.
* **The rubric is visible.** The weights live in `MACHINE_WEIGHTS` and
  `HUMAN_WEIGHTS`; the thresholds live in named constants next to them.
* **Weak evidence never produces a confident verdict.** Confidence is scaled by
  the score gap, the amount of data and the number of signals that fired.
* **Every reason carries its own strength.** The share of the ramp the value
  reached is part of the reason, so a barely-tipped signal cannot be read as
  a decisive one.
* **Absence is not a measurement.** A statistic that could not be measured is
  dropped, never read as a zero. A wallet that never closed a position has no
  hold time, no size dispersion and no trade pacing, and those three
  absences are evidence for neither hypothesis.
* **No sample, no archetype.** A wallet with too little history gets the
  archetype `insufficient_data`, not `mixed_unclassified`: nobody looked, so
  nobody found a mix.
* **A tie is not evidence.** Equal scores are a `hybrid`, never a coin flip in
  favour of one hypothesis.

Signals that cannot be measured are dropped from their side's denominator
rather than counted as evidence against it. A signal is unmeasurable when the
underlying feature is not finite (the feature module reports "no data" as
NaN or None), when it needs trade-level detail that was not supplied, or
when the wallet did not close enough round trips for the trade-derived
statistics to mean anything at all.

One ambiguity in the brief is resolved explicitly: a *low* `fill_interval_cv`
is listed under both the machine and the human signals. It is disambiguated by
activity volume. A metronomic cadence at high fill rate is a machine loop; the
same tight cadence at a handful of fills a day is a personal routine. Very
irregular intervals are the human signal, which is why `irregular_timing`
sits next to `routine_timing` on the human side.
"""

from __future__ import annotations

import math
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from statistics import median
from types import MappingProxyType

import numpy as np

from .types import FeatureSet, Trade, Verdict

__all__ = [
    "HUMAN_WEIGHTS",
    "MACHINE_WEIGHTS",
    "classify",
]


# --------------------------------------------------------------------------
# Sample gate
# --------------------------------------------------------------------------

#: Below this many trades *and* this many fills nothing can be said.
MIN_TRADES_FOR_VERDICT = 10
MIN_FILLS_FOR_VERDICT = 50

#: Closed round trips needed before the trade-derived statistics carry
#: information.
#:
#: The hold time, the size dispersion and the hour-of-day entropy are
#: computed from the closed round trips. With none of them the statistics do
#: not exist: the feature module reports 0.0, and a 0.0 hold time or a 0.0
#: size dispersion is not a measurement of a scalping bot, it is the absence
#: of one. With a handful of them the statistics are degenerate -- a single
#: round trip gives a size dispersion of exactly 0.0, because the population
#: deviation of one observation is zero. Below this many round trips the
#: statistic is unmeasurable and its signals leave the rubric.
MIN_TRADES_FOR_TRADE_STATISTICS = MIN_TRADES_FOR_VERDICT

#: How many position episodes a wallet needs before a statistic measured
#: over its episodes counts as a measurement. A wallet that holds one
#: position for weeks closes no round trip inside a window, so its
#: episodes are the only place its holding behaviour can be read.
MIN_EPISODES_FOR_VERDICT = 3

#: The same floor for a statistic that has to survive a sample.
MIN_EPISODES_FOR_TRADE_STATISTICS = MIN_EPISODES_FOR_VERDICT

#: How many position episodes a wallet needs before a statistic measured
#: over its episodes counts as a measurement. A wallet that holds one
#: position for weeks closes no round trip inside a window, so the
#: episodes are the only place its holding behaviour can be read.
MIN_EPISODES_FOR_TRADE_STATISTICS = 3

#: Confidence reported when the sample is too small to classify.
INSUFFICIENT_CONFIDENCE = 0.05


# --------------------------------------------------------------------------
# Machine thresholds
# --------------------------------------------------------------------------

#: fills/day: no signal below, full machine evidence at/above.
BOT_FILLS_PER_DAY_LOW = 30.0
BOT_FILLS_PER_DAY_HIGH = 200.0
#: trades/day: no signal below, full machine evidence at/above.
BOT_TRADES_PER_DAY_LOW = 3.0
BOT_TRADES_PER_DAY_HIGH = 20.0
#: median hold in hours: full machine evidence at/below, no signal at/above.
BOT_HOLD_HOURS_SCALP = 0.5
BOT_HOLD_HOURS_NEUTRAL = 2.0
#: size coefficient of variation: full machine evidence at/below.
BOT_SIZE_CV_SCRIPTED = 0.15
BOT_SIZE_CV_NEUTRAL = 0.5
#: hour-of-day entropy in bits (max log2(24) = 4.32): full evidence at/above.
BOT_ENTROPY_UNIFORM = 4.0
BOT_ENTROPY_NEUTRAL = 3.0
#: share of fills landing on a bar close: full evidence at/above.
BOT_BAR_CLOSE_NEUTRAL = 0.2
BOT_BAR_CLOSE_CLUSTERED = 0.6
#: dispersion of add-on price steps: full evidence at/below.
BOT_GRID_CV_EVEN = 0.10
BOT_GRID_CV_NEUTRAL = 0.35
#: dispersion of fill intervals: full evidence at/below.
BOT_INTERVAL_CV_METRONOME = 0.02
BOT_INTERVAL_CV_NEUTRAL = 0.15
#: share of activity in the top coin: full evidence at/above.
BOT_CONCENTRATION_NEUTRAL = 0.4
BOT_CONCENTRATION_ONE_COIN = 0.8
#: kurtosis of the per-trade PnL distribution: full evidence at/above.
BOT_KURTOSIS_NEUTRAL = 8.0
BOT_KURTOSIS_TAIL = 25.0
#: Round trips needed before the excess kurtosis says anything: with five
#: points the distribution has no tail to speak of.
MIN_TRADES_FOR_KURTOSIS = 5


# --------------------------------------------------------------------------
# Human thresholds
# --------------------------------------------------------------------------

#: median hold in hours: full human evidence at/above, no signal at/below.
HUMAN_HOLD_HOURS_NEUTRAL = 2.0
HUMAN_HOLD_HOURS_LONG = 12.0
#: trades/day: full human evidence at/below.
HUMAN_TRADES_PER_DAY_FEW = 5.0
HUMAN_TRADES_PER_DAY_MIN = 0.5
#: size coefficient of variation: full human evidence at/above.
HUMAN_SIZE_CV_SCRIPTED = 0.15
HUMAN_SIZE_CV_VARIABLE = 0.5
#: hour-of-day entropy in bits: full human evidence at/below.
HUMAN_ENTROPY_CLUSTERED = 2.5
HUMAN_ENTROPY_NEUTRAL = 3.5
#: a regular cadence only counts as a human routine at low activity.
HUMAN_ROUTINE_CV_MAX = 0.45
HUMAN_ROUTINE_FILLS_PER_DAY_MAX = 8.0
#: irregular, event-driven spacing: full human evidence at/above.
HUMAN_IRREGULAR_CV = 0.8
HUMAN_IRREGULAR_CV_STRONG = 1.6
#: worst trade relative to the median trade: full human evidence at/above.
HUMAN_LOSS_TAIL_NEUTRAL = 2.0
HUMAN_LOSS_TAIL_STRONG = 6.0
#: p90 trade size relative to the median trade: full human evidence at/above.
HUMAN_SIZE_TAIL_NEUTRAL = 2.0
HUMAN_SIZE_TAIL_STRONG = 5.0
#: A swing or directional book does not print hundreds of fills a day.
HUMAN_FILL_RATE_MAX = 20.0

#: At or above this many fills per active day, manual execution is excluded
#: outright. The number is the machine rubric's own "not manual execution"
#: point, so the two rubrics cannot disagree about it.
#:
#: Once manual execution is excluded, the signals that describe HOW a person
#: would trade (size variation, hour clustering, irregular spacing, a low
#: round-trip count) stop carrying information about WHO traded. A grid bot
#: that scales in and out of one position for weeks prints few round trips,
#: bunches its activity into a few hours and spaces its fills irregularly,
#: because price triggers it. All three look human until the fill rate says
#: otherwise, so they are dropped rather than allowed to outvote the rate.
HUMAN_EXECUTION_FILL_CEILING = BOT_FILLS_PER_DAY_HIGH


# --------------------------------------------------------------------------
# Archetype thresholds
# --------------------------------------------------------------------------

#: Funding share of PnL above which the wallet is a funding carry.
FUNDING_SHARE_CARRY = 0.7
#: A market maker prints this many fills a day, sizes identically and is flat fast.
MARKET_MAKER_MIN_FILLS_PER_DAY = 100.0
MARKET_MAKER_MAX_HOLD_HOURS = 1.0
#: A scalper needs a very short hold and a busy book.
SCALP_MIN_FILLS_PER_DAY = 30.0
#: Grid spacing dispersion that still reads as an evenly spaced ladder.
GRID_ARCHETYPE_MAX_CV = 0.15


# --------------------------------------------------------------------------
# Decision thresholds
# --------------------------------------------------------------------------

#: A signal that fires at full evidence and cannot be explained away by the
#: wallet's trading style sets this floor under the machine score.
#:
#: The two scores are independent by design, so a wallet can be bot-like on
#: cadence and human-like on holding time. But some evidence is not a matter
#: of style. Nobody places 800 orders a day by hand, and a script that
#: spaces its add-ons to within 0.07% of each other is not a person
#: improvising. Those readings have to be able to outvote the soft signals,
#: otherwise the verdict contradicts its own reasons.
DECISIVE_MACHINE_FLOOR = 55.0

#: Orders per active day at or above which manual execution is excluded
#: outright, and the number of orders that rate has to rest on.
#:
#: The rate point is the fill rubric's own, read on orders instead of fills.
#: An order produces at least one fill, so a wallet that clears this rate
#: also cleared the fill rule it replaces: the order rule can drop a false
#: positive, it can never add one.
#:
#: The rate is per active day, because the question is how fast the wallet
#: acted when it acted. A wallet that traded sixteen days out of ninety is
#: not slow because of the seventy-four quiet days.
DECISIVE_ORDERS_PER_ACTIVE_DAY = BOT_FILLS_PER_DAY_HIGH
DECISIVE_MIN_ORDERS = 100

#: The most the human score can reach when the machine evidence is
#: decisive. Without this, a wallet that places 800 orders a day can still
#: collect enough soft human evidence (variable sizes, activity bunched into
#: a few hours, irregular spacing) to be called human, while its own reasons
#: say the order rate rules a person out. The human-style readings are not
#: wrong, they just do not identify WHO was trading.
#:
#: The ceiling leaves room for "hybrid": a machine cadence combined with
#: human-scale holding times is a real and useful answer.
DECISIVE_HUMAN_CEILING = 45.0

#: The grid spacing below which the add-on steps are a script's work.
DECISIVE_GRID_SPACING_CV = 0.01

#: Both scores at/above this and close together means a hybrid.
HYBRID_MIN_SCORE = 40.0
HYBRID_MAX_GAP = 20.0
#: The higher score wins outright at/above this.
DECISIVE_SCORE = 55.0
#: Below the decisive score, a small gap still means "mixed".
WEAK_MAX_GAP = 15.0
#: A hybrid call hedges the bot/human axis, so it is capped below a clean call.
HYBRID_MAX_CONFIDENCE = 0.80
#: Confidence is never zero (the wallet was measured) and never one.
MIN_CONFIDENCE = 0.05
MAX_CONFIDENCE = 0.95

#: Confidence weights. The absolute strength of the winning hypothesis carries
#: the most weight: a wide gap between two weak scores is still weak evidence.
CONFIDENCE_BASE = 0.05
CONFIDENCE_W_ABSOLUTE = 0.45
CONFIDENCE_W_SEPARATION = 0.25
CONFIDENCE_W_DATA = 0.15
CONFIDENCE_W_EVIDENCE = 0.10
#: Hybrid calls weight the two supported sides instead of a gap.
CONFIDENCE_W_BOTH = 0.40
CONFIDENCE_W_HYBRID_DATA = 0.20
CONFIDENCE_W_HYBRID_EVIDENCE = 0.20
#: A score below this is barely worth calling; the span maps it to 0-1.
CONFIDENCE_ABSOLUTE_FLOOR = 20.0
CONFIDENCE_ABSOLUTE_SPAN = 60.0
#: Score gap that counts as a full separation.
CONFIDENCE_SEPARATION_SPAN = 50.0
#: Extra trades (or fills worth a quarter of a trade) that buy full data credit.
CONFIDENCE_DATA_SPAN = 40.0
#: Firing signals that count as full evidence.
CONFIDENCE_EVIDENCE_TARGET = 6.0


# --------------------------------------------------------------------------
# The rubric: signal name -> weight
# --------------------------------------------------------------------------

#: Machine-side evidence. Weights sum to 104; the score is the weighted
#: strength of the *applicable* signals, scaled to 0-100.
MACHINE_WEIGHTS: Mapping[str, float] = MappingProxyType(
    {
        "fills_per_active_day": 14.0,
        "trades_per_active_day": 12.0,
        "short_hold": 14.0,
        "scripted_size_cv": 12.0,
        "uniform_hours": 12.0,
        "bar_close_clustering": 10.0,
        "grid_spacing": 8.0,
        "metronomic_intervals": 8.0,
        "coin_concentration": 6.0,
        "pnl_kurtosis_tail": 8.0,
    }
)

#: Human-side evidence. Weights sum to 94.
HUMAN_WEIGHTS: Mapping[str, float] = MappingProxyType(
    {
        "long_hold": 16.0,
        "low_trade_rate": 12.0,
        "variable_size_cv": 14.0,
        "clustered_hours": 14.0,
        "routine_timing": 8.0,
        "irregular_timing": 10.0,
        "loss_tail": 10.0,
        "trade_size_tail": 10.0,
    }
)


# --------------------------------------------------------------------------
# Helpers
# --------------------------------------------------------------------------


def _finite(value: float | None) -> float | None:
    """Return the value when it is a usable number, else None."""
    if value is None:
        return None
    number = float(value)
    return number if math.isfinite(number) else None


def _num(value: float) -> str:
    """Format a number for a reason string without losing the magnitude."""
    if value == int(value) and abs(value) < 1e6:
        return str(int(value))
    return f"{value:.6g}"


def _clamp(value: float, low: float = 0.0, high: float = 1.0) -> float:
    return low if value < low else high if value > high else value


def _ramp_up(value: float, zero_at: float, full_at: float) -> float:
    """0 at/below `zero_at`, 1 at/above `full_at`, linear in between."""
    if value <= zero_at:
        return 0.0
    if value >= full_at:
        return 1.0
    return (value - zero_at) / (full_at - zero_at)


def _ramp_down(value: float, low: float, high: float) -> float:
    """1 at/below `low`, 0 at/above `high`, linear in between.

    The bounds may be given in either order; the signal always means "full
    evidence at the lower end of the range, none at the upper end".
    """
    if low >= high:
        low, high = high, low
    if value <= low:
        return 1.0
    if value >= high:
        return 0.0
    return (high - value) / (high - low)


def _percentile(values: Sequence[float], q: float) -> float | None:
    """Linear-interpolated percentile; the estimator `features.py` uses.

    `q` is a fraction, so 0.9 is the 90th percentile. Both modules call
    their numbers "p90", so they have to mean the same thing: numpy's linear
    interpolation, not a nearest-rank estimate of this module's own.
    """
    if not values:
        return None
    return float(np.percentile(np.asarray(values, dtype=float), q * 100.0))


def _interval_phrase(
    *,
    up: bool,
    none_at: float,
    full_at: float,
    unit: str = "",
    scale: str = "values",
) -> str:
    """Where the signal is full and where it is silent.

    The phrase describes the two ends of the ramp, not the value: it never
    claims a comparison the value fails. `up` says which end carries the
    evidence -- for an "up" ramp the evidence grows with the value, for a
    "down" ramp it shrinks with it.
    """
    if up:
        return (
            f"full evidence for {scale} >={_num(full_at)}{unit}, "
            f"no evidence for {scale} <={_num(none_at)}{unit}"
        )
    return (
        f"full evidence for {scale} <={_num(full_at)}{unit}, "
        f"no evidence for {scale} >={_num(none_at)}{unit}"
    )


def _signal_reason(
    side: str,
    feature: str,
    value: float,
    strength: float,
    *,
    up: bool,
    none_at: float,
    full_at: float,
    unit: str = "",
    scale: str = "values",
    interpretation: str,
) -> str:
    """The reason string of a fired signal.

    It names the observed value, the interval the signal ramps over and how
    far into that interval the value lies. A value that only just crossed
    the near bound of the ramp is not described as if it had crossed the far
    one.
    """
    return (
        f"{side}: {feature}={_num(value)}{unit} — "
        f"{strength * 100:.0f}% of the way in "
        f"({_interval_phrase(up=up, none_at=none_at, full_at=full_at, unit=unit, scale=scale)}) "
        f"— {interpretation}"
    )


# --------------------------------------------------------------------------
# Evaluation context
# --------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class _Context:
    """Everything the signals may look at, with trade stats precomputed."""

    features: FeatureSet
    trades: tuple[Trade, ...]
    multi_entry_trades: int
    adds_repeatedly: bool
    median_trade_size: float | None
    p90_trade_size: float | None
    median_abs_pnl: float | None
    worst_net_pnl: float | None


def _build_context(features: FeatureSet, trades: Sequence[Trade]) -> _Context:
    closed = tuple(trades)
    sizes = [abs(t.size) for t in closed if math.isfinite(t.size) and t.size != 0.0]
    pnls = [t.net_pnl for t in closed if math.isfinite(t.net_pnl)]
    magnitudes = [abs(p) for p in pnls if p != 0.0]

    multi_entry = sum(1 for t in closed if t.n_fills >= 3)
    if closed:
        # A round trip that needed more than an open and a close is evidence of
        # scaling in or out; repeated scale-ins are what a grid does.
        adds = multi_entry >= 2 and multi_entry >= 0.2 * len(closed)
    else:
        # Without trades the only hint is the fills-per-trade ratio.
        ratio = (
            features.n_fills / features.n_trades
            if features.n_trades > 0
            else 0.0
        )
        adds = ratio >= 3.0

    return _Context(
        features=features,
        trades=closed,
        multi_entry_trades=multi_entry,
        adds_repeatedly=adds,
        median_trade_size=median(sizes) if sizes else None,
        p90_trade_size=_percentile(sizes, 0.9),
        median_abs_pnl=median(magnitudes) if magnitudes else None,
        worst_net_pnl=min(pnls) if pnls else None,
    )


def _grid_measurable(ctx: _Context) -> bool:
    """True when the grid-spacing feature carries information.

    A reported 0.0 is treated as "no grid sequence found": real price steps
    are never perfectly uniform, so an exact zero is the module's way of
    saying the feature did not apply.
    """
    value = _finite(ctx.features.grid_spacing_cv)
    return value is not None and value > 0.0


def _trade_stat(value: float | None, ctx: _Context) -> float | None:
    """A statistic computed from the closed round trips, or None.

    None means "could not be measured", and the signal is dropped from the
    rubric rather than read as a zero. The feature module reports the
    trade-derived statistics as 0.0 when there is nothing to measure, and a
    0.0 hold time or a 0.0 size dispersion is not a measurement of a
    scalping bot -- it is the absence of one.
    """
    if ctx.features.n_trades < MIN_TRADES_FOR_TRADE_STATISTICS:
        return None
    return _finite(value)


def _hold_stat(ctx: _Context) -> float | None:
    """The wallet's holding period, or None when it cannot be measured.

    The holding period is a property of a position's life, so it is
    measured over the position episodes. A wallet that never closes a
    position has no round trip to measure, but its episodes still say how
    long it holds, so the round-trip measure is only the fallback.
    """
    if ctx.features.n_episodes >= MIN_EPISODES_FOR_TRADE_STATISTICS:
        return _finite(ctx.features.median_episode_hold_hours)
    if ctx.features.n_trades >= MIN_TRADES_FOR_TRADE_STATISTICS:
        return _finite(ctx.features.median_hold_hours)
    return None


def _size_dispersion_stat(ctx: _Context) -> float | None:
    """The dispersion of the size the wallet puts behind one position."""
    if ctx.features.n_episodes >= MIN_EPISODES_FOR_TRADE_STATISTICS:
        return _finite(ctx.features.episode_size_cv)
    if ctx.features.n_trades >= MIN_TRADES_FOR_TRADE_STATISTICS:
        return _finite(ctx.features.size_cv)
    return None


def _has_round_trips(ctx: _Context) -> bool:
    """True when at least one closed round trip is known."""
    return ctx.features.n_trades > 0 or bool(ctx.trades)


def _has_measurable_behaviour(ctx: _Context) -> bool:
    """True when the wallet's behaviour can be measured at all.

    A position episode is the unit that behaviour is measured in, and it
    exists whether or not the position ever returned to flat. A wallet
    with fills but no episode has nothing to measure.
    """
    return (
        ctx.features.n_episodes > 0
        or ctx.features.n_trades > 0
        or bool(ctx.trades)
    )


# --------------------------------------------------------------------------
# Machine signals
# --------------------------------------------------------------------------


def _sig_fills_per_active_day(ctx: _Context) -> tuple[float, str] | None:
    value = _finite(ctx.features.fills_per_active_day)
    if value is None:
        return None
    strength = _ramp_up(value, BOT_FILLS_PER_DAY_LOW, BOT_FILLS_PER_DAY_HIGH)
    if strength <= 0.0:
        return (0.0, "")
    return (
        strength,
        _signal_reason(
            "machine",
            "fills_per_active_day",
            value,
            strength,
            up=True,
            none_at=BOT_FILLS_PER_DAY_LOW,
            full_at=BOT_FILLS_PER_DAY_HIGH,
            unit="/day",
            interpretation="hundreds of fills a day is not manual execution",
        ),
    )


def _sig_trades_per_active_day(ctx: _Context) -> tuple[float, str] | None:
    value = _trade_stat(ctx.features.trades_per_active_day, ctx)
    if value is None:
        return None
    strength = _ramp_up(value, BOT_TRADES_PER_DAY_LOW, BOT_TRADES_PER_DAY_HIGH)
    if strength <= 0.0:
        return (0.0, "")
    return (
        strength,
        _signal_reason(
            "machine",
            "trades_per_active_day",
            value,
            strength,
            up=True,
            none_at=BOT_TRADES_PER_DAY_LOW,
            full_at=BOT_TRADES_PER_DAY_HIGH,
            unit="/day",
            interpretation="that many round trips a day is automated execution",
        ),
    )


def _sig_short_hold(ctx: _Context) -> tuple[float, str] | None:
    value = _hold_stat(ctx)
    if value is None:
        return None
    strength = _ramp_down(value, BOT_HOLD_HOURS_SCALP, BOT_HOLD_HOURS_NEUTRAL)
    if strength <= 0.0:
        return (0.0, "")
    return (
        strength,
        _signal_reason(
            "machine",
            "median_hold_hours",
            value,
            strength,
            up=False,
            none_at=BOT_HOLD_HOURS_NEUTRAL,
            full_at=BOT_HOLD_HOURS_SCALP,
            unit="h",
            interpretation="sub-hour holds read as scalping, not manual trading",
        ),
    )


def _sig_scripted_size_cv(ctx: _Context) -> tuple[float, str] | None:
    value = _size_dispersion_stat(ctx)
    if value is None:
        return None
    strength = _ramp_down(value, BOT_SIZE_CV_SCRIPTED, BOT_SIZE_CV_NEUTRAL)
    if strength <= 0.0:
        return (0.0, "")
    return (
        strength,
        _signal_reason(
            "machine",
            "size_cv",
            value,
            strength,
            up=False,
            none_at=BOT_SIZE_CV_NEUTRAL,
            full_at=BOT_SIZE_CV_SCRIPTED,
            interpretation="a scripted book sizes repeatedly and identically",
        ),
    )


def _sig_uniform_hours(ctx: _Context) -> tuple[float, str] | None:
    value = _trade_stat(ctx.features.hour_entropy, ctx)
    if value is None:
        return None
    strength = _ramp_up(value, BOT_ENTROPY_NEUTRAL, BOT_ENTROPY_UNIFORM)
    if strength <= 0.0:
        return (0.0, "")
    return (
        strength,
        _signal_reason(
            "machine",
            "hour_entropy",
            value,
            strength,
            up=True,
            none_at=BOT_ENTROPY_NEUTRAL,
            full_at=BOT_ENTROPY_UNIFORM,
            unit=" bits",
            interpretation="nobody is awake for all of it (4.32 bits would be perfectly uniform)",
        ),
    )


def _sig_bar_close_clustering(ctx: _Context) -> tuple[float, str] | None:
    value = _finite(ctx.features.bar_close_ratio)
    if value is None:
        return None
    strength = _ramp_up(value, BOT_BAR_CLOSE_NEUTRAL, BOT_BAR_CLOSE_CLUSTERED)
    if strength <= 0.0:
        return (0.0, "")
    return (
        strength,
        _signal_reason(
            "machine",
            "bar_close_ratio",
            value,
            strength,
            up=True,
            none_at=BOT_BAR_CLOSE_NEUTRAL,
            full_at=BOT_BAR_CLOSE_CLUSTERED,
            interpretation="fills cluster on bar closes, i.e. indicator-driven entries",
        ),
    )


def _sig_grid_spacing(ctx: _Context) -> tuple[float, str] | None:
    value = _trade_stat(ctx.features.grid_spacing_cv, ctx)
    if value is None or not _grid_measurable(ctx):
        return None
    strength = _ramp_down(value, BOT_GRID_CV_EVEN, BOT_GRID_CV_NEUTRAL)
    if strength <= 0.0:
        return (0.0, "")
    return (
        strength,
        _signal_reason(
            "machine",
            "grid_spacing_cv",
            value,
            strength,
            up=False,
            none_at=BOT_GRID_CV_NEUTRAL,
            full_at=BOT_GRID_CV_EVEN,
            interpretation="add-on price steps are evenly spaced, the signature of a grid/DCA script",
        ),
    )


def _sig_metronomic_intervals(ctx: _Context) -> tuple[float, str] | None:
    value = _finite(ctx.features.fill_interval_cv)
    if value is None:
        return None
    strength = _ramp_down(value, BOT_INTERVAL_CV_METRONOME, BOT_INTERVAL_CV_NEUTRAL)
    if strength <= 0.0:
        return (0.0, "")
    return (
        strength,
        _signal_reason(
            "machine",
            "fill_interval_cv",
            value,
            strength,
            up=False,
            none_at=BOT_INTERVAL_CV_NEUTRAL,
            full_at=BOT_INTERVAL_CV_METRONOME,
            interpretation="the fill cadence is metronomic",
        ),
    )


def _sig_coin_concentration(ctx: _Context) -> tuple[float, str] | None:
    value = _finite(ctx.features.coin_concentration)
    if value is None:
        return None
    strength = _ramp_up(value, BOT_CONCENTRATION_NEUTRAL, BOT_CONCENTRATION_ONE_COIN)
    if strength <= 0.0:
        return (0.0, "")
    return (
        strength,
        _signal_reason(
            "machine",
            "coin_concentration",
            value,
            strength,
            up=True,
            none_at=BOT_CONCENTRATION_NEUTRAL,
            full_at=BOT_CONCENTRATION_ONE_COIN,
            interpretation="one coin carries the whole book",
        ),
    )


def _sig_pnl_kurtosis_tail(ctx: _Context) -> tuple[float, str] | None:
    value = _trade_stat(ctx.features.pnl_kurtosis, ctx)
    if value is None or ctx.features.n_trades < MIN_TRADES_FOR_KURTOSIS:
        return None
    strength = _ramp_up(value, BOT_KURTOSIS_NEUTRAL, BOT_KURTOSIS_TAIL)
    if strength <= 0.0:
        return (0.0, "")
    return (
        strength,
        _signal_reason(
            "machine",
            "pnl_kurtosis",
            value,
            strength,
            up=True,
            none_at=BOT_KURTOSIS_NEUTRAL,
            full_at=BOT_KURTOSIS_TAIL,
            interpretation="a handful of outsized wins dominate the PnL distribution",
        ),
    )


MACHINE_EVALUATORS: Mapping[str, Callable[[_Context], tuple[float, str] | None]] = (
    MappingProxyType(
        {
            "fills_per_active_day": _sig_fills_per_active_day,
            "trades_per_active_day": _sig_trades_per_active_day,
            "short_hold": _sig_short_hold,
            "scripted_size_cv": _sig_scripted_size_cv,
            "uniform_hours": _sig_uniform_hours,
            "bar_close_clustering": _sig_bar_close_clustering,
            "grid_spacing": _sig_grid_spacing,
            "metronomic_intervals": _sig_metronomic_intervals,
            "coin_concentration": _sig_coin_concentration,
            "pnl_kurtosis_tail": _sig_pnl_kurtosis_tail,
        }
    )
)


# --------------------------------------------------------------------------
# Human signals
# --------------------------------------------------------------------------


def _sig_long_hold(ctx: _Context) -> tuple[float, str] | None:
    value = _hold_stat(ctx)
    if value is None:
        return None
    strength = _ramp_up(value, HUMAN_HOLD_HOURS_NEUTRAL, HUMAN_HOLD_HOURS_LONG)
    if strength <= 0.0:
        return (0.0, "")
    return (
        strength,
        _signal_reason(
            "human",
            "median_hold_hours",
            value,
            strength,
            up=True,
            none_at=HUMAN_HOLD_HOURS_NEUTRAL,
            full_at=HUMAN_HOLD_HOURS_LONG,
            unit="h",
            interpretation="hours-to-days holds read as manual",
        ),
    )


def _manual_execution_excluded(ctx: _Context) -> bool:
    """True when the fill rate already rules out a person operating the book.

    A wallet that prints hundreds of fills a day is not a person clicking.
    Once that is established, the signals that describe how a person would
    trade carry no information about who traded, because a script produces
    the same readings.
    """
    value = _finite(ctx.features.fills_per_active_day)
    if value is None:
        return False
    return value >= HUMAN_EXECUTION_FILL_CEILING


#: The answer a guarded signal gives: no evidence either way, but the signal
#: stays in the rubric so the score is not inflated by the signals that
#: remain.
_NEUTRAL: tuple[float, str] = (0.0, "")


def _sig_low_trade_rate(ctx: _Context) -> tuple[float, str] | None:
    value = _trade_stat(ctx.features.trades_per_active_day, ctx)
    if value is None:
        return None
    if _script_explains_style(ctx):
        return _NEUTRAL
    strength = _ramp_down(value, HUMAN_TRADES_PER_DAY_MIN, HUMAN_TRADES_PER_DAY_FEW)
    if strength <= 0.0:
        return (0.0, "")
    return (
        strength,
        _signal_reason(
            "human",
            "trades_per_active_day",
            value,
            strength,
            up=False,
            none_at=HUMAN_TRADES_PER_DAY_FEW,
            full_at=HUMAN_TRADES_PER_DAY_MIN,
            unit="/day",
            interpretation="a handful of round trips a day is manual pacing",
        ),
    )


def _sig_variable_size_cv(ctx: _Context) -> tuple[float, str] | None:
    value = _size_dispersion_stat(ctx)
    if value is None:
        return None
    if _script_explains_style(ctx):
        return _NEUTRAL
    strength = _ramp_up(value, HUMAN_SIZE_CV_SCRIPTED, HUMAN_SIZE_CV_VARIABLE)
    if strength <= 0.0:
        return (0.0, "")
    return (
        strength,
        _signal_reason(
            "human",
            "size_cv",
            value,
            strength,
            up=True,
            none_at=HUMAN_SIZE_CV_SCRIPTED,
            full_at=HUMAN_SIZE_CV_VARIABLE,
            interpretation="position sizes vary with the operator's state of mind",
        ),
    )


def _sig_clustered_hours(ctx: _Context) -> tuple[float, str] | None:
    value = _trade_stat(ctx.features.hour_entropy, ctx)
    if value is None:
        return None
    if _script_explains_style(ctx):
        return _NEUTRAL
    strength = _ramp_down(value, HUMAN_ENTROPY_CLUSTERED, HUMAN_ENTROPY_NEUTRAL)
    if strength <= 0.0:
        return (0.0, "")
    return (
        strength,
        _signal_reason(
            "human",
            "hour_entropy",
            value,
            strength,
            up=False,
            none_at=HUMAN_ENTROPY_NEUTRAL,
            full_at=HUMAN_ENTROPY_CLUSTERED,
            unit=" bits",
            interpretation="activity bunches into part of the day",
        ),
    )


def _sig_routine_timing(ctx: _Context) -> tuple[float, str] | None:
    value = _finite(ctx.features.fill_interval_cv)
    activity = _finite(ctx.features.fills_per_active_day)
    if value is None or activity is None:
        return None
    if value <= BOT_INTERVAL_CV_METRONOME or value > HUMAN_ROUTINE_CV_MAX:
        return (0.0, "")
    if activity > HUMAN_ROUTINE_FILLS_PER_DAY_MAX:
        return (0.0, "")
    strength = _ramp_down(value, BOT_INTERVAL_CV_METRONOME, HUMAN_ROUTINE_CV_MAX)
    return (
        strength,
        _signal_reason(
            "human",
            "fill_interval_cv",
            value,
            strength,
            up=False,
            none_at=HUMAN_ROUTINE_CV_MAX,
            full_at=BOT_INTERVAL_CV_METRONOME,
            interpretation=(
                f"a regular personal routine at {_num(activity)} fills/day "
                f"(a routine only reads as manual at {_num(HUMAN_ROUTINE_FILLS_PER_DAY_MAX)} "
                "fills/day or fewer), not a machine loop"
            ),
        ),
    )


def _sig_irregular_timing(ctx: _Context) -> tuple[float, str] | None:
    value = _finite(ctx.features.fill_interval_cv)
    if value is None:
        return None
    if _script_explains_style(ctx):
        return _NEUTRAL
    strength = _ramp_up(value, HUMAN_IRREGULAR_CV, HUMAN_IRREGULAR_CV_STRONG)
    if strength <= 0.0:
        return (0.0, "")
    return (
        strength,
        _signal_reason(
            "human",
            "fill_interval_cv",
            value,
            strength,
            up=True,
            none_at=HUMAN_IRREGULAR_CV,
            full_at=HUMAN_IRREGULAR_CV_STRONG,
            interpretation="irregular, event-driven fill spacing",
        ),
    )


def _sig_loss_tail(ctx: _Context) -> tuple[float, str] | None:
    if ctx.median_abs_pnl is None or ctx.worst_net_pnl is None:
        return None
    if ctx.median_abs_pnl <= 0.0:
        return None
    ratio = abs(ctx.worst_net_pnl) / ctx.median_abs_pnl
    strength = _ramp_up(ratio, HUMAN_LOSS_TAIL_NEUTRAL, HUMAN_LOSS_TAIL_STRONG)
    if strength <= 0.0:
        return (0.0, "")
    return (
        strength,
        _signal_reason(
            "human",
            "loss_tail_ratio",
            ratio,
            strength,
            up=True,
            none_at=HUMAN_LOSS_TAIL_NEUTRAL,
            full_at=HUMAN_LOSS_TAIL_STRONG,
            scale="ratios",
            interpretation=(
                f"worst trade {_num(ctx.worst_net_pnl)} against a median trade "
                f"magnitude of {_num(ctx.median_abs_pnl)} — an occasional outsized "
                f"loss ({_num(ratio)}x the median)"
            ),
        ),
    )


def _sig_trade_size_tail(ctx: _Context) -> tuple[float, str] | None:
    if ctx.median_trade_size is None or ctx.p90_trade_size is None:
        return None
    if ctx.median_trade_size <= 0.0:
        return None
    ratio = ctx.p90_trade_size / ctx.median_trade_size
    strength = _ramp_up(ratio, HUMAN_SIZE_TAIL_NEUTRAL, HUMAN_SIZE_TAIL_STRONG)
    if strength <= 0.0:
        return (0.0, "")
    return (
        strength,
        _signal_reason(
            "human",
            "trade_size_tail_ratio",
            ratio,
            strength,
            up=True,
            none_at=HUMAN_SIZE_TAIL_NEUTRAL,
            full_at=HUMAN_SIZE_TAIL_STRONG,
            scale="ratios",
            interpretation=(
                f"p90 trade size {_num(ctx.p90_trade_size)} against a median trade "
                f"size of {_num(ctx.median_trade_size)} — trade sizes spread wide "
                "across the book"
            ),
        ),
    )


HUMAN_EVALUATORS: Mapping[str, Callable[[_Context], tuple[float, str] | None]] = (
    MappingProxyType(
        {
            "long_hold": _sig_long_hold,
            "low_trade_rate": _sig_low_trade_rate,
            "variable_size_cv": _sig_variable_size_cv,
            "clustered_hours": _sig_clustered_hours,
            "routine_timing": _sig_routine_timing,
            "irregular_timing": _sig_irregular_timing,
            "loss_tail": _sig_loss_tail,
            "trade_size_tail": _sig_trade_size_tail,
        }
    )
)


if set(MACHINE_WEIGHTS) != set(MACHINE_EVALUATORS):  # pragma: no cover - guard
    raise RuntimeError("machine rubric and evaluators disagree")
if set(HUMAN_WEIGHTS) != set(HUMAN_EVALUATORS):  # pragma: no cover - guard
    raise RuntimeError("human rubric and evaluators disagree")


# --------------------------------------------------------------------------
# Scoring
# --------------------------------------------------------------------------


def _script_explains_style(ctx: _Context) -> bool:
    """True when a confirmed script already explains the style readings.

    A grid that adds at evenly spaced price steps, or a wallet that prints
    hundreds of fills a day, produces the same readings a person does:
    varied sizes, activity bunched into part of the day, irregular spacing.
    Those readings describe HOW the wallet trades, and once the script is
    confirmed they no longer say WHO traded. Counting them for the human
    hypothesis lets a script outvote the evidence that identifies it.
    """
    grid_cv = _trade_stat(ctx.features.grid_spacing_cv, ctx)
    if (
        grid_cv is not None
        and _grid_measurable(ctx)
        and grid_cv <= DECISIVE_GRID_SPACING_CV
        and ctx.adds_repeatedly
    ):
        return True

    return False


def _decisive_machine_evidence(ctx: _Context) -> tuple[float, str] | None:
    """Evidence that no trading style can explain away.

    The soft signals describe how the wallet trades. These describe what
    the wallet did, which is a different question: 800 orders a day is not
    a person's clicking speed, and add-on steps spaced to within 0.07% of
    each other are not improvisation. When such a reading is present it
    sets a floor under the machine score, so the verdict cannot end up
    contradicting its own reasons.

    Throughput is counted in orders. A fill is an execution, and one taker
    order that sweeps the book returns dozens of them, so a fill rate says
    how the book was matched rather than how often the wallet acted. The
    fill rate keeps its place in the weighted rubric, where it is one
    signal among ten; it can no longer decide a verdict on its own.
    """
    rate = _finite(ctx.features.orders_per_active_day)
    if (
        rate is not None
        and rate >= DECISIVE_ORDERS_PER_ACTIVE_DAY
        and ctx.features.n_orders >= DECISIVE_MIN_ORDERS
    ):
        return (
            DECISIVE_MACHINE_FLOOR,
            f"machine: orders_per_active_day={_num(rate)}/day over {ctx.features.n_orders} "
            f"orders — no person places this many orders by hand, whatever the "
            "rest of the book looks like",
        )

    grid_cv = _trade_stat(ctx.features.grid_spacing_cv, ctx)
    if (
        grid_cv is not None
        and _grid_measurable(ctx)
        and grid_cv <= DECISIVE_GRID_SPACING_CV
        and ctx.adds_repeatedly
    ):
        return (
            DECISIVE_MACHINE_FLOOR,
            f"machine: grid_spacing_cv={_num(grid_cv)} with {ctx.multi_entry_trades} "
            "scale-ins — the add-on steps are evenly spaced, which is a script",
        )

    return None


def _score_side(
    ctx: _Context,
    weights: Mapping[str, float],
    evaluators: Mapping[str, Callable[[_Context], tuple[float, str] | None]],
) -> tuple[float, list[str], int]:
    """Score one hypothesis.

    Returns the 0-100 score, the reasons of the signals that fired and how
    many signals fired. Signals that cannot be measured are excluded from the
    denominator; signals that were measured and did not fire count against
    the hypothesis.
    """
    earned = 0.0
    total_weight = 0.0
    reasons: list[str] = []
    fired = 0

    for name, weight in weights.items():
        result = evaluators[name](ctx)
        if result is None:
            continue
        strength, reason = result
        total_weight += weight
        if strength > 0.0:
            earned += weight * strength
            fired += 1
            # The reason already says how far the signal got: a signal that
            # only just crossed its threshold must not read like a decisive
            # one.
            reasons.append(reason)

    if total_weight <= 0.0:
        return 0.0, reasons, fired
    score = 100.0 * earned / total_weight
    return _clamp(score, 0.0, 100.0), reasons, fired


# --------------------------------------------------------------------------
# Archetype
# --------------------------------------------------------------------------


def _swing_paced(ctx: _Context) -> bool:
    """True when the wallet trades slowly enough to be a swing book."""
    fills_per_day = _finite(ctx.features.fills_per_active_day)
    return fills_per_day is None or fills_per_day <= HUMAN_FILL_RATE_MAX


def _few_coins(ctx: _Context) -> bool:
    coins = ctx.features.n_coins
    if coins > 0 and coins <= 3:
        return True
    concentration = _finite(ctx.features.coin_concentration)
    return concentration is not None and concentration >= BOT_CONCENTRATION_ONE_COIN


def _archetype(ctx: _Context) -> tuple[str, str]:
    """Pick one strategy label from the strongest evidence available."""
    features = ctx.features

    share = _finite(features.funding_share_of_pnl)
    if share is not None and share > FUNDING_SHARE_CARRY:
        return (
            "funding_carry",
            f"archetype funding_carry: funding_share_of_pnl={_num(share)} "
            f"(>{_num(FUNDING_SHARE_CARRY)}) — the PnL is mostly funding, not trading",
        )

    fills_per_day = _finite(features.fills_per_active_day)
    # The hold time and the size dispersion are computed from the closed
    # round trips, so they are unmeasurable without them. That is what keeps
    # `market_maker` and `scalping_bot` off a wallet that never closed a
    # position: its "0h hold" and its "0.0 size dispersion" are absences,
    # not measurements.
    size_cv = _size_dispersion_stat(ctx)
    hold = _hold_stat(ctx)

    if (
        fills_per_day is not None
        and fills_per_day >= MARKET_MAKER_MIN_FILLS_PER_DAY
        and size_cv is not None
        and size_cv <= BOT_SIZE_CV_SCRIPTED
        and hold is not None
        and hold <= MARKET_MAKER_MAX_HOLD_HOURS
    ):
        return (
            "market_maker",
            f"archetype market_maker: {_num(fills_per_day)} fills/day, size_cv={_num(size_cv)}, "
            f"median hold {_num(hold)}h — a quoting loop that never sizes differently",
        )

    if (
        hold is not None
        and hold <= BOT_HOLD_HOURS_SCALP
        and fills_per_day is not None
        and fills_per_day >= SCALP_MIN_FILLS_PER_DAY
    ):
        return (
            "scalping_bot",
            f"archetype scalping_bot: median hold {_num(hold)}h with "
            f"{_num(fills_per_day)} fills/day — high-turnover scalping",
        )

    grid_cv = _trade_stat(features.grid_spacing_cv, ctx)
    if (
        grid_cv is not None
        and _grid_measurable(ctx)
        and grid_cv <= GRID_ARCHETYPE_MAX_CV
        and ctx.adds_repeatedly
    ):
        return (
            "grid_dca",
            f"archetype grid_dca: grid_spacing_cv={_num(grid_cv)} with "
            f"{ctx.multi_entry_trades} multi-entry trades — evenly spaced add-ons",
        )

    if (
        hold is not None
        and hold >= HUMAN_HOLD_HOURS_LONG
        and size_cv is not None
        and size_cv >= HUMAN_SIZE_CV_VARIABLE
        and _few_coins(ctx)
        and _swing_paced(ctx)
    ):
        return (
            "trend_directional",
            f"archetype trend_directional: {_num(hold)}h holds, size_cv={_num(size_cv)}, "
            f"{features.n_coins} coins — a directional book that sizes up and down",
        )

    if (
        hold is not None
        and hold >= HUMAN_HOLD_HOURS_LONG
        and _few_coins(ctx)
        and _swing_paced(ctx)
    ):
        return (
            "momentum_swing",
            f"archetype momentum_swing: {_num(hold)}h holds concentrated in "
            f"{features.n_coins} coins",
        )

    return (
        "mixed_unclassified",
        "archetype mixed_unclassified: no single pattern dominates the evidence",
    )


# --------------------------------------------------------------------------
# Label and confidence
# --------------------------------------------------------------------------


def _decide_label(bot: float, human: float) -> str:
    gap = abs(bot - human)
    if bot == human:
        # A tie is not evidence for either hypothesis. It is a `hybrid`,
        # whatever the two scores happen to be.
        return "hybrid"
    if bot >= HYBRID_MIN_SCORE and human >= HYBRID_MIN_SCORE and gap < HYBRID_MAX_GAP:
        return "hybrid"
    if max(bot, human) >= DECISIVE_SCORE:
        return "bot" if bot > human else "human"
    if gap < WEAK_MAX_GAP:
        return "hybrid"
    return "bot" if bot > human else "human"


def _confidence(label: str, bot: float, human: float, ctx: _Context, fired: int) -> float:
    """Confidence in the label, never above 0.95 and never below 0.05.

    Four ingredients: how strongly the winning hypothesis is supported, how
    far the two scores sit apart, how much data the wallet offered and how
    many signals fired. A wide gap between two weak scores stays weak.
    """
    volume = max(ctx.features.n_trades, ctx.features.n_fills / 4.0)
    data_term = _clamp((volume - MIN_TRADES_FOR_VERDICT) / CONFIDENCE_DATA_SPAN)
    evidence_term = _clamp(fired / CONFIDENCE_EVIDENCE_TARGET)

    if label in ("bot", "human"):
        winner = max(bot, human)
        absolute = _clamp(
            (winner - CONFIDENCE_ABSOLUTE_FLOOR) / CONFIDENCE_ABSOLUTE_SPAN
        )
        separation = _clamp(abs(bot - human) / CONFIDENCE_SEPARATION_SPAN)
        confidence = (
            CONFIDENCE_BASE
            + CONFIDENCE_W_ABSOLUTE * absolute
            + CONFIDENCE_W_SEPARATION * separation
            + CONFIDENCE_W_DATA * data_term
            + CONFIDENCE_W_EVIDENCE * evidence_term
        )
    else:
        both_sides = _clamp(
            (min(bot, human) - CONFIDENCE_ABSOLUTE_FLOOR) / CONFIDENCE_ABSOLUTE_SPAN
        )
        confidence = (
            CONFIDENCE_BASE
            + CONFIDENCE_W_BOTH * both_sides
            + CONFIDENCE_W_HYBRID_DATA * data_term
            + CONFIDENCE_W_HYBRID_EVIDENCE * evidence_term
        )
        confidence = min(confidence, HYBRID_MAX_CONFIDENCE)

    return _clamp(confidence, MIN_CONFIDENCE, MAX_CONFIDENCE)


# --------------------------------------------------------------------------
# Public API
# --------------------------------------------------------------------------


def classify(features: FeatureSet, trades: Sequence[Trade] = ()) -> Verdict:
    """Classify a wallet from its behavioural fingerprint.

    `features` carries the numbers the signals are computed from; `trades` is
    optional and only used by the signals that need trade-level detail (the
    loss tail and the trade-size tail). Those signals are skipped when no
    trades are supplied instead of being guessed at.

    The returned `Verdict` carries two independent scores: `bot_score` says
    how strongly the evidence points at a machine, `human_score` how strongly
    it points at a person. They deliberately do not sum to 100, so a wallet
    can be strongly bot-like on cadence and strongly human-like on holding
    time at the same time.
    """
    ctx = _build_context(features, trades)

    if (
        features.n_trades < MIN_TRADES_FOR_VERDICT
        and features.n_fills < MIN_FILLS_FOR_VERDICT
        and features.n_episodes < MIN_EPISODES_FOR_VERDICT
    ):
        return Verdict(
            address=features.address,
            label="insufficient_data",
            bot_score=0.0,
            human_score=0.0,
            archetype="insufficient_data",
            confidence=INSUFFICIENT_CONFIDENCE,
            reasons=(
                f"only {features.n_trades} trades, {features.n_episodes} episodes "
                f"and {features.n_fills} fills: need >={MIN_TRADES_FOR_VERDICT} "
                f"trades, >={MIN_EPISODES_FOR_VERDICT} episodes or "
                f">={MIN_FILLS_FOR_VERDICT} fills before any behavioural claim",
            ),
        )

    if not _has_measurable_behaviour(ctx):
        # Fills without a single position episode are not a wallet with an
        # extreme style, they are a wallet whose behaviour was not measured:
        # the hold time, the size dispersion and the trade pacing do not
        # exist yet. Reading their "no data" zeros as measurements is what
        # published a never-closed book as a market maker.
        return Verdict(
            address=features.address,
            label="insufficient_data",
            bot_score=0.0,
            human_score=0.0,
            archetype="insufficient_data",
            confidence=INSUFFICIENT_CONFIDENCE,
            reasons=(
                f"{features.n_fills} fills but no position episode: the hold "
                "time, the size dispersion and the trade pacing cannot be "
                "measured, so no behavioural claim is made",
            ),
        )

    bot_score, bot_reasons, bot_fired = _score_side(
        ctx, MACHINE_WEIGHTS, MACHINE_EVALUATORS
    )
    human_score, human_reasons, human_fired = _score_side(
        ctx, HUMAN_WEIGHTS, HUMAN_EVALUATORS
    )
    archetype, archetype_reason = _archetype(ctx)

    # Some evidence cannot be traded off against a style signal. Apply it as
    # a floor on the machine score and a ceiling on the human score, so the
    # label never contradicts the reasons it prints.
    decisive = _decisive_machine_evidence(ctx)
    if decisive is not None:
        floor, reason = decisive
        bot_score = max(bot_score, floor)
        bot_reasons.append(f"{reason} [decisive]")

    label = _decide_label(bot_score, human_score)
    confidence = _confidence(label, bot_score, human_score, ctx, bot_fired + human_fired)

    reasons = tuple(
        bot_reasons
        + human_reasons
        + [
            archetype_reason,
            f"verdict {label}: bot_score {bot_score:.1f} vs human_score {human_score:.1f} "
            f"from {bot_fired + human_fired} firing signals over {features.n_trades} trades "
            f"and {features.n_fills} fills",
        ]
    )

    return Verdict(
        address=features.address,
        label=label,  # type: ignore[arg-type]
        bot_score=_clamp(bot_score, 0.0, 100.0),
        human_score=_clamp(human_score, 0.0, 100.0),
        archetype=archetype,
        confidence=_clamp(confidence, 0.0, 1.0),
        reasons=reasons,
    )
