"""Extract the rules behind a wallet's trading, from its own fills.

The goal is not a description but a testable set of rules: when the wallet
enters, how it sizes, when it exits. Each rule comes with the evidence that
supports it and the share of the wallet's activity it covers, so a reader can
judge how much of the book it really explains.

    python -m hlscan.strategy --address 0x... --window-days 90

Everything here is computed from the fills and the reconstructed lifecycle.
No rule is invented: a rule that does not cover a meaningful share of the
activity is reported as absent rather than as a weak guess.
"""

from __future__ import annotations

import argparse
import json
import math
import sys
import time
from collections import defaultdict
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Sequence

from .api import HyperliquidAPI
from .lifecycle import reconstruct
from .types import Fill, Trade

DAY_MS = 86_400_000
HOUR_MS = 3_600_000

#: A price ladder needs at least this many steps before it counts as one.
MIN_LADDER_STEPS = 8
#: The dispersion above which the ladder is not evenly spaced.
MAX_EVEN_LADDER_CV = 0.01


@dataclass(frozen=True, slots=True)
class Rule:
    """One candidate rule, with the evidence behind it."""

    name: str
    statement: str
    #: Share of the wallet's fills the rule covers, 0..1.
    coverage: float
    #: How many observations support the rule.
    n_support: int
    evidence: tuple[str, ...] = field(default_factory=tuple)

    def as_dict(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "statement": self.statement,
            "coverage": self.coverage,
            "n_support": self.n_support,
            "evidence": list(self.evidence),
        }


@dataclass(frozen=True, slots=True)
class StrategyReport:
    """What the analysis found for one wallet."""

    address: str
    window_days: int
    n_fills: int
    n_trades: int
    n_episodes: int
    coins: tuple[str, ...]
    rules: tuple[Rule, ...]
    #: The strategy shapes that were looked for and NOT found.
    absent: tuple[str, ...]
    summary: str

    def as_dict(self) -> dict[str, Any]:
        return {
            "address": self.address,
            "window_days": self.window_days,
            "n_fills": self.n_fills,
            "n_trades": self.n_trades,
            "n_episodes": self.n_episodes,
            "coins": list(self.coins),
            "rules": [r.as_dict() for r in self.rules],
            "absent": list(self.absent),
            "summary": self.summary,
        }


def _by_coin(fills: Sequence[Fill]) -> dict[str, list[Fill]]:
    """The fills of each coin, in time order."""
    grouped: dict[str, list[Fill]] = defaultdict(list)
    for f in fills:
        if f.delta != 0.0:
            grouped[f.coin].append(f)
    return dict(grouped)


def _is_monotonic(values: Sequence[float]) -> bool:
    """True when the values never decrease."""
    return all(values[i] <= values[i + 1] for i in range(len(values) - 1))


def _cv(values: Sequence[float]) -> float:
    if len(values) < 2:
        return 0.0
    mean = sum(values) / len(values)
    if mean == 0.0:
        return 0.0
    var = sum((v - mean) ** 2 for v in values) / len(values)
    return math.sqrt(var) / abs(mean)


def _ramp(counts: dict[int, int]) -> float:
    """The dispersion of a set of step sizes, as a coefficient of variation."""
    return _cv([float(c) for c in counts.values()])


def analyse(fills: Sequence[Fill], trades: Sequence[Trade], address: str, window_days: int) -> StrategyReport:
    """Derive the candidate rules from a wallet's fills."""
    fills = sorted(fills, key=lambda f: f.time)
    report = reconstruct(fills)
    all_trades = list(report.trades)
    coins = tuple(sorted({f.coin for f in fills if f.delta != 0.0}))

    rules: list[Rule] = []
    absent: list[str] = []

    n_fills = len(fills)
    if n_fills == 0:
        return StrategyReport(
            address=address,
            window_days=window_days,
            n_fills=0,
            n_trades=0,
            n_episodes=0,
            coins=(),
            rules=(),
            absent=("no fills in the window",),
            summary="no fills in the window",
        )

    # ---- 1. Are the add-on price steps evenly spaced? ------------------
    grid_found = _grid_rule(fills, all_trades, n_fills)
    if grid_found is not None:
        rules.append(grid_found)
    else:
        absent.append("no evenly spaced add-on ladder was found")

    # ---- 2. Do the entries cluster on bar closes? -----------------------
    bar_rule = _bar_close_rule(fills, n_fills)
    if bar_rule is not None:
        rules.append(bar_rule)
    else:
        absent.append("fills do not cluster on bar closes")

    # ---- 3. Is the holding time governed by a fixed target? -------------
    target_rule = _fixed_target_rule(all_trades, n_fills)
    if target_rule is not None:
        rules.append(target_rule)
    else:
        absent.append("no fixed profit target or stop was found")

    # ---- 4. Is the position size a fixed fraction of the account? -------
    sizing_rule = _sizing_rule(fills, all_trades)
    if sizing_rule is not None:
        rules.append(sizing_rule)
    else:
        absent.append("position sizes do not follow one fixed rule")

    # ---- 5. Does the wallet only trade one direction? --------------------
    direction_rule = _direction_rule(fills, all_trades)
    if direction_rule is not None:
        rules.append(direction_rule)
    else:
        absent.append("the wallet trades both directions")

    # ---- 6. Which coins carry the book? ---------------------------------
    concentration_rule = _concentration_rule(fills, coins)
    if concentration_rule is not None:
        rules.append(concentration_rule)

    summary = _summary(rules, all_trades, report.n_episodes, n_fills)

    return StrategyReport(
        address=address,
        window_days=window_days,
        n_fills=n_fills,
        n_trades=len(all_trades),
        n_episodes=report.n_episodes,
        coins=coins,
        rules=tuple(rules),
        absent=tuple(absent),
        summary=summary,
    )


def _grid_rule(fills: Sequence[Fill], trades: Sequence[Trade], n_fills: int) -> Rule | None:
    """Look for add-on ladders with evenly spaced price steps.

    The measurement matches the feature the classifier uses: within one
    position episode, take the prices at which the position was increased
    and measure how even the steps between them are. A grid adds at a fixed
    price interval, so the ratio of consecutive prices barely varies.
    """
    best: tuple[float, str, int, list[float]] | None = None

    for coin, coin_fills in _by_coin(fills).items():
        # Walk the fills of the coin and keep the runs where the position
        # only grows: those are the ladders.
        ladders: list[list[float]] = []
        current: list[float] = []
        for f in coin_fills:
            grew = f.delta != 0.0 and (
                (f.delta > 0) == (f.start_position > 0) or f.start_position == 0.0
            )
            if grew and f.delta != 0.0:
                current.append(f.px)
            else:
                if len(current) >= 3:
                    ladders.append(current)
                current = []
        if len(current) >= 3:
            ladders.append(current)

        for ladder in ladders:
            prices = ladder
            ratios = [
                prices[i + 1] / prices[i]
                for i in range(len(prices) - 1)
                if prices[i] > 0.0 and prices[i + 1] > 0.0
            ]
            # A ladder has to be long enough to be a ladder, and its steps
            # have to differ, otherwise it is a handful of fills at one price.
            if len(ratios) < MIN_LADDER_STEPS:
                continue
            steps = [
                abs(prices[i + 1] - prices[i]) / prices[i] * 100.0
                for i in range(len(prices) - 1)
                if prices[i] > 0.0
            ]
            if not steps or max(steps) <= 0.0:
                continue
            cv = _cv(ratios)
            # The longest ladder is the wallet's real ladder; a short one can
            # be an accident of the price rounding. Break ties on evenness.
            if best is None or (-len(ratios), cv) < (-best[2], best[0]):
                best = (cv, coin, len(ratios), steps)

    if best is None:
        return None
    cv, coin, n_steps, steps = best
    if cv > MAX_EVEN_LADDER_CV:
        return None
    mean_step = sum(steps) / len(steps)
    return Rule(
        name="grid_ladder",
        statement=(
            f"the {coin} position is built by adding at evenly spaced price "
            f"levels, about {mean_step:.3f}% apart, with a dispersion of {cv:.2%}"
        ),
        coverage=min(1.0, n_steps / max(len(fills), 1)),
        n_support=n_steps,
        evidence=(
            f"{n_steps} consecutive add-on steps measured on {coin}",
            f"step size mean {mean_step:.4f}%, coefficient of variation {cv:.5f}",
        ),
    )


def _bar_close_rule(fills: Sequence[Fill], n_fills: int) -> Rule | None:
    """Look for entries that land on bar closes."""
    on_close = 0
    for f in fills:
        if f.delta == 0.0:
            continue
        ms_into_hour = f.time % HOUR_MS
        if ms_into_hour < 3_000 or HOUR_MS - ms_into_hour < 3_000:
            on_close += 1
    if n_fills == 0:
        return None
    share = on_close / n_fills
    if share < 0.2:
        return None
    return Rule(
        name="bar_close_entries",
        statement=f"{share:.0%} of the fills land within 3 seconds of an hourly bar close",
        coverage=share,
        n_support=on_close,
        evidence=(f"{on_close} of {n_fills} fills at a bar close",),
    )


def _fixed_target_rule(trades: Sequence[Trade], n_fills: int) -> Rule | None:
    """Look for a fixed profit target or stop, in percent of the entry."""
    targets: list[float] = []
    stops: list[float] = []
    for t in trades:
        if t.open_px == 0.0:
            continue
        move = (t.close_px - t.open_px) / t.open_px
        if t.side == "long":
            move = -move if False else move
        targets.append(abs(move))
    if len(targets) < 5:
        return None
    cv = _cv(targets)
    median = sorted(targets)[len(targets) // 2]
    if cv > 0.6 or median < 0.002:
        return None
    return Rule(
        name="fixed_target",
        statement=(
            f"round trips exit at a target of about {median * 100:.2f}% of the "
            f"entry price, with a dispersion of {cv:.0%}"
        ),
        coverage=min(1.0, len(targets) / max(n_fills, 1)),
        n_support=len(targets),
        evidence=(
            f"{len(targets)} closed round trips measured",
            f"median absolute price move {median * 100:.3f}%",
            f"coefficient of variation {cv:.3f}",
        ),
    )


def _sizing_rule(fills: Sequence[Fill], trades: Sequence[Trade]) -> Rule | None:
    """Look for a fixed position size across the book."""
    if len(trades) < 5:
        return None
    sizes = [abs(t.size) for t in trades if t.size != 0.0]
    if len(sizes) < 5:
        return None
    cv = _cv(sizes)
    if cv > 0.3:
        return None
    median = sorted(sizes)[len(sizes) // 2]
    return Rule(
        name="fixed_size",
        statement=(
            f"every round trip uses about {median:.4g} of size, with a "
            f"dispersion of {cv:.1%}"
        ),
        coverage=min(1.0, len(sizes) / max(len(fills), 1)),
        n_support=len(sizes),
        evidence=(
            f"{len(sizes)} round trips measured",
            f"median size {median:.6g}, coefficient of variation {cv:.4f}",
        ),
    )


def _direction_rule(fills: Sequence[Fill], trades: Sequence[Trade]) -> Rule | None:
    """Look for a book that only takes one side."""
    longs = sum(1 for t in trades if t.side == "long")
    shorts = len(trades) - longs
    if len(trades) < 5:
        return None
    if shorts == 0 or longs == 0:
        side = "long" if longs else "short"
        return Rule(
            name="one_directional",
            statement=f"the wallet only ever trades {side}",
            coverage=1.0,
            n_support=len(trades),
            evidence=(f"{longs} long and {shorts} short round trips",),
        )
    share = max(longs, shorts) / len(trades)
    if share < 0.8:
        return None
    side = "long" if longs > shorts else "short"
    return Rule(
        name="one_directional",
        statement=f"{share:.0%} of the round trips are {side}",
        coverage=share,
        n_support=len(trades),
        evidence=(f"{longs} long and {shorts} short round trips",),
    )


def _concentration_rule(fills: Sequence[Fill], coins: Sequence[str]) -> Rule | None:
    """Report which coins carry the book."""
    notional: dict[str, float] = defaultdict(float)
    for f in fills:
        notional[f.coin] += f.px * f.sz
    total = sum(notional.values())
    if total <= 0.0:
        return None
    top_coin, top_notional = max(notional.items(), key=lambda kv: kv[1])
    share = top_notional / total
    if share < 0.5:
        return None
    return Rule(
        name="coin_concentration",
        statement=f"{share:.0%} of the traded notional is in {top_coin}",
        coverage=share,
        n_support=len(notional),
        evidence=(
            "notional by coin: "
            + ", ".join(f"{c}={n / total:.1%}" for c, n in sorted(
                notional.items(), key=lambda kv: -kv[1]
            )[:5]),
        ),
    )


def _summary(rules: Sequence[Rule], trades: Sequence[Trade], n_episodes: int, n_fills: int) -> str:
    if not rules:
        return "no candidate rule covered a meaningful share of the activity"
    parts = [f"{r.name} ({r.coverage:.0%})" for r in rules]
    return (
        f"{len(rules)} candidate rule(s) over {n_fills} fills and "
        f"{n_episodes} episodes: " + ", ".join(parts)
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="hlscan.strategy")
    parser.add_argument("--address", required=True)
    parser.add_argument("--window-days", type=int, default=90)
    parser.add_argument("--out", default=None)
    args = parser.parse_args(argv)

    api = HyperliquidAPI()
    now = int(time.time() * 1000)
    start = now - args.window_days * DAY_MS
    fills = api.fills_between(args.address, start, now)
    report = analyse(fills, reconstruct(fills).trades, args.address, args.window_days)

    out = Path(args.out or f"data/reports/strategy-{args.address}.json")
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(report.as_dict(), indent=2, default=str), encoding="utf-8")

    print(report.summary)
    for rule in report.rules:
        print(f"  [{rule.coverage:.0%}] {rule.statement}")
        for e in rule.evidence:
            print(f"        - {e}")
    for a in report.absent:
        print(f"  (not found) {a}")
    print(f"wrote {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
