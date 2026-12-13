"""Turn the analysed bundles into the deliverable: an equity curve and a report.

    python -m hlscan.report --address 0x... --out data/reports/0x....md

The equity curve is drawn from the closed round trips, so it shows the wallet's
realised result over time. The report states what was measured, how it was
measured, and what the numbers do and do not support.
"""

from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .api import HyperliquidAPI
from .pipeline import analyse_address
from .types import Fill

DAY_MS = 86_400_000


def _stamp(ms: int) -> str:
    return datetime.fromtimestamp(ms / 1000, tz=timezone.utc).strftime("%Y-%m-%d %H:%M")


def _equity_points(fills: list[Fill]) -> list[tuple[int, float]]:
    """Cumulative booked PnL over time, one point per day.

    The exchange books PnL on the fill that closes a position, so the curve
    follows the fills themselves rather than the reconstructed trades. That
    way it agrees with what the exchange shows for the account.
    """
    by_day: dict[int, float] = {}
    for fill in fills:
        day = fill.time // DAY_MS
        by_day[day] = by_day.get(day, 0.0) + fill.closed_pnl
    points: list[tuple[int, float]] = []
    running = 0.0
    for day in sorted(by_day):
        running += by_day[day]
        points.append((day, running))
    return points


def _svg_curve(points: list[tuple[int, float]], width: int = 900, height: int = 260) -> str:
    """A small inline equity curve. Values only, no external assets."""
    if len(points) < 2:
        return "<p>not enough points for a curve</p>"
    xs = [p[0] for p in points]
    ys = [p[1] for p in points]
    x0, x1 = min(xs), max(xs)
    y0, y1 = min(ys), max(ys)
    if x1 == x0:
        x1 = x0 + 1
    if y1 == y0:
        y1 = y0 + 1
    pad_l, pad_r, pad_t, pad_b = 64, 16, 16, 34
    inner_w = width - pad_l - pad_r
    inner_h = height - pad_t - pad_b

    def sx(value: float) -> float:
        return pad_l + (value - x0) / (x1 - x0) * inner_w

    def sy(value: float) -> float:
        return pad_t + (1.0 - (value - y0) / (y1 - y0)) * inner_h

    path = " ".join(
        f"{'M' if i == 0 else 'L'}{sx(x):.1f},{sy(y):.1f}" for i, (x, y) in enumerate(points)
    )
    zero_y = sy(0.0) if y0 <= 0.0 <= y1 else None
    grid = []
    for frac in (0.0, 0.5, 1.0):
        value = y0 + (y1 - y0) * frac
        yy = sy(value)
        grid.append(
            f'<line x1="{pad_l}" y1="{yy:.1f}" x2="{width - pad_r}" y2="{yy:.1f}" '
            f'stroke="var(--border)" stroke-width="1"/>'
        )
        grid.append(
            f'<text x="{pad_l - 8}" y="{yy + 4:.1f}" text-anchor="end" '
            f'font-size="11" fill="var(--muted)">{value:,.0f}</text>'
        )
    dates = []
    for frac in (0.0, 1.0):
        value = x0 + (x1 - x0) * frac
        xx = sx(value)
        dates.append(
            f'<text x="{xx:.1f}" y="{height - 10}" text-anchor="middle" '
            f'font-size="11" fill="var(--muted)">{datetime.fromtimestamp(value * 86400, tz=timezone.utc).strftime("%Y-%m-%d")}</text>'
        )
    zero = (
        f'<line x1="{pad_l}" y1="{zero_y:.1f}" x2="{width - pad_r}" y2="{zero_y:.1f}" '
        f'stroke="var(--muted)" stroke-width="1" stroke-dasharray="4 3"/>'
        if zero_y is not None
        else ""
    )
    return (
        f'<svg viewBox="0 0 {width} {height}" width="100%" role="img" '
        f'aria-label="cumulative booked profit and loss by day">'
        + "".join(grid)
        + zero
        + f'<path d="{path}" fill="none" stroke="var(--accent)" stroke-width="2"/>'
        + "".join(dates)
        + "</svg>"
    )


def _fmt(value: float) -> str:
    return f"{value:,.2f}"


def build_report(bundle: Any, window_days: int) -> str:
    features = bundle.features
    verdict = bundle.verdict
    trades = bundle.trades
    fills = list(bundle.fills)
    points = _equity_points(fills)

    booked = sum(f.closed_pnl for f in fills)
    fees = sum(f.fee for f in fills)
    expected = booked + fees

    lines: list[str] = []
    lines.append(f"# {bundle.address}")
    lines.append("")
    lines.append(f"Window: {window_days} days ending {datetime.now(tz=timezone.utc):%Y-%m-%d}.")
    lines.append("")
    lines.append("## Reconciliation with the exchange")
    lines.append("")
    lines.append("| Quantity | Value |")
    lines.append("| --- | --- |")
    lines.append(f"| Booked `closedPnl` over all fills | {_fmt(booked)} |")
    lines.append(f"| Booked fees | {_fmt(fees)} |")
    lines.append(f"| Exchange total (booked + fees) | {_fmt(expected)} |")
    lines.append(f"| This report's `net_pnl` | {_fmt(features.net_pnl)} |")
    lines.append(f"| **Difference** | **{_fmt(features.net_pnl - expected)}** |")
    lines.append("")
    lines.append("## Equity curve (booked PnL by day)")
    lines.append("")
    lines.append(_svg_curve(points))
    lines.append("")
    lines.append("## Measured behaviour")
    lines.append("")
    lines.append("| Metric | Value |")
    lines.append("| --- | --- |")
    lines.append(f"| Fills | {features.n_fills} |")
    lines.append(f"| Position episodes | {features.n_episodes} |")
    lines.append(f"| Closed round trips | {features.n_trades} |")
    lines.append(f"| Coins traded | {features.n_coins} |")
    lines.append(f"| Active days | {features.active_days} |")
    lines.append(f"| Fills per active day | {features.fills_per_active_day:.1f} |")
    lines.append(f"| Trades per active day | {features.trades_per_active_day:.2f} |")
    lines.append(f"| Median hold (closed round trips) | {features.median_hold_hours:.2f} h |")
    lines.append(f"| Median hold (position episodes) | {features.median_episode_hold_hours:.2f} h |")
    lines.append(f"| Shortest / longest episode hold | {features.min_episode_hold_hours:.2f} h / {features.max_episode_hold_hours:.2f} h |")
    lines.append(f"| Episodes still open at the window end | {features.n_open_episodes} |")
    lines.append(f"| Episode win rate | {features.episode_win_rate:.1%} |")
    lines.append(f"| Episode profit factor | {features.episode_profit_factor:.2f} |")
    lines.append(f"| P10 / P90 hold | {features.p10_hold_hours:.2f} h / {features.p90_hold_hours:.2f} h |")
    lines.append(f"| Win rate | {features.win_rate:.1%} |")
    lines.append(f"| Profit factor | {features.profit_factor:.2f} |")
    lines.append(f"| Net PnL (trading) | {_fmt(features.net_pnl)} |")
    lines.append(f"| of which booked on positions still open | {_fmt(features.open_episode_pnl)} |")
    lines.append(f"| Funding PnL | {_fmt(features.funding_pnl)} |")
    lines.append(f"| Net PnL including funding | {_fmt(features.net_pnl_including_funding)} |")
    lines.append(f"| Max drawdown (equity curve) | {_fmt(features.max_drawdown_usd)} |")
    lines.append(f"| Max drawdown (closed round trips) | {_fmt(features.max_trade_drawdown_usd)} |")
    lines.append(f"| Expectancy per trade | {_fmt(features.expectancy_usd)} |")
    lines.append(f"| Best / worst trade | {_fmt(features.best_trade_usd)} / {_fmt(features.worst_trade_usd)} |")
    lines.append(f"| Long trade share | {features.long_trade_share:.1%} |")
    lines.append(f"| Funding PnL | {_fmt(features.funding_pnl)} |")
    lines.append(f"| Funding share of gross PnL | {features.funding_share_of_pnl:.1%} |")
    lines.append(f"| Hour-of-day entropy | {features.hour_entropy:.2f} bits |")
    lines.append(f"| Position size CV | {features.size_cv:.2f} |")
    lines.append("")
    strategy = getattr(bundle, "strategy", None)
    if strategy is not None:
        lines.append("## The rules behind the fills")
        lines.append("")
        if strategy.rules:
            lines.append("| Rule | What it says | Coverage | Support |")
            lines.append("| --- | --- | --- | --- |")
            for rule in strategy.rules:
                lines.append(
                    f"| `{rule.name}` | {rule.statement} | {rule.coverage:.0%} of the fills "
                    f"| {rule.n_support} observations |"
                )
            lines.append("")
            for rule in strategy.rules:
                for evidence in rule.evidence:
                    lines.append(f"- `{rule.name}`: {evidence}")
            lines.append("")
        if strategy.absent:
            lines.append(
                "Looked for and not found in this window: "
                + ", ".join(strategy.absent)
                + ". A rule that was not found is a rule that was not visible "
                "here, not a rule that does not exist."
            )
            lines.append("")

    lines.append("## Machine or human")
    lines.append("")
    lines.append(f"- Verdict: **{verdict.label}** (confidence {verdict.confidence:.2f})")
    lines.append(f"- Machine score {verdict.bot_score:.0f}, human score {verdict.human_score:.0f}")
    lines.append(f"- Strategy archetype: `{verdict.archetype}`")
    lines.append("")
    for reason in verdict.reasons:
        lines.append(f"- {reason}")
    lines.append("")
    if bundle.notes:
        lines.append("## Caveats")
        lines.append("")
        for note in bundle.notes:
            lines.append(f"- {note}")
        lines.append("")
    if trades:
        lines.append("## Closed round trips")
        lines.append("")
        lines.append("| Opened | Closed | Coin | Side | Size | Entry | Exit | Net PnL | Hold (h) |")
        lines.append("| --- | --- | --- | --- | --- | --- | --- | --- | --- |")
        for trade in trades[:60]:
            lines.append(
                f"| {_stamp(trade.open_time)} | {_stamp(trade.close_time)} | {trade.coin} | "
                f"{trade.side} | {trade.size:.6g} | {trade.open_px:g} | {trade.close_px:g} | "
                f"{_fmt(trade.net_pnl)} | {trade.hold_seconds / 3600:.2f} |"
            )
        if len(trades) > 60:
            lines.append(f"| ... | | | | | | | | {len(trades) - 60} more |")
        lines.append("")
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="hlscan.report")
    parser.add_argument("--address", required=True)
    parser.add_argument("--window-days", type=int, default=90)
    parser.add_argument("--out", default=None)
    args = parser.parse_args(argv)

    import time

    api = HyperliquidAPI()
    now = int(time.time() * 1000)
    start = now - args.window_days * DAY_MS
    bundle = analyse_address(api, args.address, start_ms=start, end_ms=now)
    text = build_report(bundle, args.window_days)

    out = Path(args.out or f"data/reports/{args.address}.md")
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(text, encoding="utf-8")

    json_path = out.with_suffix(".json")
    json_path.write_text(
        json.dumps(
            {
                "address": bundle.address,
                "net_pnl": bundle.features.net_pnl,
                "win_rate": bundle.features.win_rate,
                "profit_factor": bundle.features.profit_factor,
                "max_drawdown_usd": bundle.features.max_drawdown_usd,
                "n_trades": bundle.features.n_trades,
                "n_fills": bundle.features.n_fills,
                "verdict": {
                    "label": bundle.verdict.label,
                    "bot_score": bundle.verdict.bot_score,
                    "human_score": bundle.verdict.human_score,
                    "archetype": bundle.verdict.archetype,
                    "confidence": bundle.verdict.confidence,
                },
                "notes": list(bundle.notes),
                "trades": [
                    {
                        "coin": t.coin,
                        "side": t.side,
                        "open_time": t.open_time,
                        "close_time": t.close_time,
                        "open_px": t.open_px,
                        "close_px": t.close_px,
                        "size": t.size,
                        "pnl": t.pnl,
                        "fees": t.fees,
                        "net_pnl": t.net_pnl,
                        "hold_seconds": t.hold_seconds,
                        "mfe": t.mfe,
                        "mae": t.mae,
                    }
                    for t in bundle.trades
                ],
            },
            indent=2,
            default=str,
        ),
        encoding="utf-8",
    )

    print(f"wrote {out}")
    print(f"wrote {json_path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
