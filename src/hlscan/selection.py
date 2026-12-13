"""Stage two of the discovery funnel: keep the wallets worth studying.

The leaderboard screen in `leaderboard.py` is a broad net. It ranks by PnL
and account size, so it is dominated by high-frequency market makers: on the
live leaderboard the top addresses execute thousands of fills a day. Those
are not copyable and they are not what this project is looking for.

This module applies the behavioural filters to the reconstructed fills. A
wallet survives only if it looks like a systematic, long-horizon book:

- enough round trips to be statistically meaningful;
- a hold time long enough to be a position, not a scalp;
- an order rate low enough to be followable, low enough to exclude market makers;
- positive realised PnL over the window with a contained drawdown.
"""

from __future__ import annotations

from dataclasses import dataclass

from .features import PROFIT_FACTOR_SENTINEL
from .types import FeatureSet, Verdict


@dataclass(frozen=True, slots=True)
class SelectionConfig:
    """Thresholds for the behavioural filter.

    The defaults encode the brief: find systematic strategies with a long
    holding period and a stable, growing account. Short-horizon high-frequency
    trading is excluded on purpose, because it cannot be copied.
    """

    #: Minimum reconstructed round trips. Below this the fingerprint is noise.
    min_trades: int = 0
    #: Minimum position episodes, open or closed. A long-horizon wallet holds
    #: one position for weeks and so completes few round trips inside a
    #: window while running many episodes. Counting only the closed ones
    #: would throw away exactly the wallets this research targets.
    min_episodes: int = 3
    #: Minimum fills. A wallet with few fills cannot show a trading rhythm.
    min_fills: int = 50
    #: Minimum median holding time in hours. Scalping is out of scope.
    min_median_hold_hours: float = 2.0
    #: Maximum median holding time in hours. Beyond this it is a passive hold.
    max_median_hold_hours: float = 24.0 * 14.0
    #: Maximum orders per day. Market makers run far above this.
    #:
    #: Orders are rarer than fills, so this is the fill ceiling's own number
    #: read on a stricter unit: a wallet that swept the book with one large
    #: taker order is no longer rejected for the fills that order produced.
    max_orders_per_day: float = 400.0
    #: Maximum fills per active day, kept under its old name so existing
    #: command lines keep working. None leaves the fill rate out of the
    #: filter: a fill rate measures how the book was matched, not how often
    #: the wallet acted.
    max_fills_per_active_day: float | None = None
    #: Minimum realised PnL over the window.
    min_net_pnl: float = 0.0
    #: Maximum drawdown as a fraction of gross profit. None disables the check.
    max_drawdown_ratio: float | None = 0.5
    #: Minimum win rate. A book that wins a third of its trades is not stable.
    min_win_rate: float = 0.45
    #: How many outcomes the win rate needs before it can judge anything. A
    #: wallet with three positions either wins twice or once, and rejecting it
    #: on that basis is rejecting it on noise. Below this sample the win rate
    #: is reported as unmeasured and the profit factor carries the test.
    min_samples_for_win_rate: int = 8
    #: How many outcomes the profit factor needs. It is a magnitude and so
    #: survives a smaller sample than a rate, but one outcome still says
    #: nothing: a single winning position has no losers to weigh it
    #: against.
    min_samples_for_profit_factor: int = 3
    #: Minimum profit factor. The winners have to outweigh the losers, which
    #: is a magnitude and so survives a small sample better than a rate.
    min_profit_factor: float = 1.0
    #: Minimum number of concrete machine rules the analysis must find. A
    #: detected price ladder or bar-close trigger is direct evidence that the
    #: wallet runs a script; a weighted score is not.
    min_rules: int = 0
    #: Require a positive funding share, i.e. the wallet was paid to hold.
    require_positive_funding: bool = False
    #: Exclude wallets whose profit is mostly funding carry rather than trading.
    max_funding_share: float | None = None
    #: Minimum share of trading PnL that must come from trading, not funding.
    min_trading_pnl_share: float | None = None


@dataclass(frozen=True, slots=True)
class SelectionResult:
    """The verdict of the behavioural filter for one wallet."""

    address: str
    passed: bool
    score: float
    reasons: tuple[str, ...]
    failures: tuple[str, ...]


def _profit_factor_text(value: float) -> str:
    """The profit factor, written so that "no losers" is not a big number."""
    if value >= PROFIT_FACTOR_SENTINEL:
        return "inf"
    return f"{value:.2f}"


def _drawdown_ratio(features: FeatureSet) -> float | None:
    """Drawdown relative to gross profit, when gross profit is positive."""
    gross = features.net_pnl - features.total_fees
    if gross <= 0.0:
        return None
    return features.max_drawdown_usd / gross


def apply_filters(
    features: FeatureSet,
    verdict: Verdict,
    config: SelectionConfig | None = None,
    n_rules: int = 0,
) -> SelectionResult:
    """Apply the behavioural filter to one analysed wallet.

    `n_rules` is how many concrete machine rules the strategy analysis
    found in the wallet's fills. A detected price ladder or bar-close
    trigger is direct evidence that the wallet runs a script; a weighted
    score that weighs several weak signals against each other is not.
    """
    config = config or SelectionConfig()
    failures: list[str] = []
    passes: list[str] = []

    # A wallet can be closed out between the leaderboard screen and the
    # analysis. Its fills are then gone, and nothing it "proved" can be
    # reproduced, so it must not be reported as a finding.
    if features.n_fills == 0:
        failures.append(
            "the wallet returns no fills now: it was closed out or moved "
            "after the leaderboard screen, so nothing about it can be checked"
        )
        return SelectionResult(
            address=features.address,
            passed=False,
            score=0.0,
            reasons=(),
            failures=tuple(failures),
        )

    # The activity measure is the episode, not the closed round trip: a
    # long-horizon wallet holds one position for weeks and completes very few
    # round trips inside a window. The two floors are alternatives, so a
    # wallet qualifies on whichever it meets.
    # The activity floor asks whether there is enough evidence for a
    # behavioural claim. Episodes are one way to have evidence and concrete
    # machine rules are another: a wallet that ran one position for three
    # months but built it with a 300-step price ladder has shown a rule
    # more clearly than a wallet with twenty short trades has.
    if config.min_episodes > 0:
        enough_episodes = features.n_episodes >= config.min_episodes
        enough_rules = n_rules >= max(1, config.min_rules)
        if not (enough_episodes or enough_rules):
            failures.append(
                f"only {features.n_episodes} position episodes and {n_rules} "
                f"machine rule(s) (need {config.min_episodes} episodes or a "
                "detected rule for the fingerprint to mean anything)"
            )
    elif features.n_trades < config.min_trades:
        failures.append(
            f"only {features.n_trades} reconstructed round trips "
            f"(need {config.min_trades} for the fingerprint to mean anything)"
        )
    if features.n_fills < config.min_fills:
        failures.append(f"only {features.n_fills} fills (need {config.min_fills})")

    # The holding period is measured over the position episodes, not over
    # the closed round trips. A wallet that holds one position for weeks
    # closes no round trip inside a window, so a round-trip measure leaves
    # the holding behaviour of exactly the books this filter targets
    # unmeasured, and reads as a zero hold.
    if features.n_episodes > 0 and features.median_episode_hold_hours > 0.0:
        hold = features.median_episode_hold_hours
        hold_basis = "median episode hold"
        censored = features.n_open_episodes
    else:
        hold = features.median_hold_hours
        hold_basis = "median round-trip hold"
        censored = 0
    if hold > 0.0:
        if hold < config.min_median_hold_hours:
            failures.append(
                f"{hold_basis} {hold:.2f}h is scalping, below the "
                f"{config.min_median_hold_hours}h floor"
            )
        else:
            suffix = (
                f" ({censored} of them still open, so the hold is a floor)"
                if censored
                else ""
            )
            passes.append(f"{hold_basis} {hold:.2f}h clears the floor{suffix}")

    # The ceiling asks how long the wallet holds a position it has closed.
    # A position that was still open at the end of the window gives only a
    # lower bound, so it cannot show that the wallet holds for longer than
    # it does, and it is not counted here.
    measured_max = features.max_closed_episode_hold_hours
    if measured_max > 0.0 and measured_max > config.max_median_hold_hours:
        failures.append(
            f"longest measured hold {measured_max:.2f}h exceeds the "
            f"{config.max_median_hold_hours:.0f}h ceiling"
        )
    elif measured_max > 0.0:
        passes.append(
            f"longest measured hold {measured_max:.2f}h stays under the "
            f"{config.max_median_hold_hours:.0f}h ceiling"
        )

    order_rate = features.orders_per_day
    if order_rate is not None and order_rate > config.max_orders_per_day:
        failures.append(
            f"{order_rate:.0f} orders per day is market-making or HFT, "
            f"above the {config.max_orders_per_day:.0f} ceiling"
        )
    elif order_rate is not None:
        passes.append(f"{order_rate:.1f} orders per day is followable")

    rate = features.fills_per_active_day
    if config.max_fills_per_active_day is not None:
        if rate > config.max_fills_per_active_day:
            failures.append(
                f"{rate:.0f} fills per active day is market-making or HFT, "
                f"above the {config.max_fills_per_active_day:.0f} ceiling"
            )
        else:
            passes.append(f"{rate:.1f} fills per active day is followable")

    if features.net_pnl < config.min_net_pnl:
        failures.append(f"net PnL {features.net_pnl:,.0f} is not positive")
    else:
        passes.append(f"net PnL {features.net_pnl:,.0f} over the window")

    # The win rate is a proportion, and a proportion over three positions
    # carries almost no information: a wallet with three positions either
    # wins twice or once. Below the sample floor the rate is reported as
    # unmeasured and the profit factor, which is a magnitude, carries the
    # test instead.
    n_outcomes = max(features.n_episodes, features.n_trades)
    if config.min_win_rate > 0 and n_outcomes >= config.min_samples_for_win_rate:
        win_rate = features.episode_win_rate if features.n_episodes else features.win_rate
        if win_rate < config.min_win_rate:
            failures.append(
                f"win rate {win_rate:.1%} over {n_outcomes} outcomes is below the "
                f"{config.min_win_rate:.0%} floor"
            )
        else:
            passes.append(f"win rate {win_rate:.1%} over {n_outcomes} outcomes")
    elif n_outcomes > 0:
        passes.append(
            f"win rate not judged: only {n_outcomes} outcomes, fewer than the "
            f"{config.min_samples_for_win_rate} the rate needs to mean anything"
        )

    if config.min_profit_factor > 0 and n_outcomes > 0:
        profit_factor = (
            features.episode_profit_factor if features.n_episodes else features.profit_factor
        )
        if n_outcomes < config.min_samples_for_profit_factor:
            passes.append(
                f"profit factor not judged: only {n_outcomes} outcomes, fewer "
                f"than the {config.min_samples_for_profit_factor} it needs"
            )
        elif profit_factor < config.min_profit_factor:
            failures.append(
                f"profit factor {_profit_factor_text(profit_factor)} over "
                f"{n_outcomes} outcomes is below the {config.min_profit_factor:.2f} floor"
            )
        else:
            passes.append(
                f"profit factor {_profit_factor_text(profit_factor)} over "
                f"{n_outcomes} outcomes"
            )

    if config.min_rules > 0:
        if n_rules < config.min_rules:
            failures.append(
                f"only {n_rules} concrete machine rule(s) found in the fills "
                f"(need {config.min_rules}): the behaviour does not show a "
                "systematic pattern that could be copied"
            )
        else:
            passes.append(f"{n_rules} concrete machine rule(s) found in the fills")

    ratio = _drawdown_ratio(features)
    if config.max_drawdown_ratio is not None and ratio is not None:
        if ratio > config.max_drawdown_ratio:
            failures.append(
                f"drawdown is {ratio:.2f}x gross profit, above the "
                f"{config.max_drawdown_ratio:.2f}x limit"
            )
        else:
            passes.append(f"drawdown {ratio:.2f}x gross profit")

    if config.min_trading_pnl_share is not None and features.net_pnl != 0:
        share = 1.0 - features.funding_share_of_pnl
        if share < config.min_trading_pnl_share:
            failures.append(
                f"only {share:.0%} of the PnL comes from trading, the rest is "
                f"funding carry"
            )

    if config.max_funding_share is not None:
        if features.funding_share_of_pnl > config.max_funding_share:
            failures.append(
                f"funding is {features.funding_share_of_pnl:.0%} of the PnL, "
                f"above the {config.max_funding_share:.0%} limit"
            )

    passed = not failures

    # Score the survivors on the qualities the brief cares about: a long
    # holding period, a consistent win rate, a contained drawdown and enough
    # evidence to be meaningful.
    score = 0.0
    if passed:
        hold_score = min(1.0, hold / 24.0)
        win_score = min(1.0, max(0.0, (features.win_rate - 0.45) / 0.35))
        evidence = min(1.0, features.n_trades / 200.0)
        pnl_score = min(1.0, max(0.0, features.net_pnl / 1_000_000.0))
        if order_rate is not None and config.max_orders_per_day > 0.0:
            calm = 1.0 - min(1.0, order_rate / config.max_orders_per_day)
        elif config.max_fills_per_active_day:
            calm = 1.0 - min(1.0, rate / config.max_fills_per_active_day)
        else:
            calm = 1.0
        score = 100.0 * (
            0.30 * hold_score
            + 0.25 * win_score
            + 0.20 * evidence
            + 0.15 * pnl_score
            + 0.10 * calm
        )

    return SelectionResult(
        address=features.address,
        passed=passed,
        score=score,
        reasons=tuple(passes),
        failures=tuple(failures),
    )
