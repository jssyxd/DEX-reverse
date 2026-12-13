"""Triage: screen many leaderboard wallets cheaply, then analyse the survivors.

    python -m hlscan.triage --limit 400 --max-orders-per-day 120 --deep 25

Stage one pulls the leaderboard, then one `userFills` request per candidate.
That is enough to know how fast a wallet trades and what it trades, which
removes the high-frequency and out-of-scope wallets cheaply. Stage two pulls
90 days of fills for the survivors and runs the full reconstruction, features
and classifier, then writes a report.

The stage-two work is network bound, so it runs a few wallets at a time.
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from .api import HyperliquidAPI
from .fastscreen import fast_screen_many
from .leaderboard import select_candidates
from .pipeline import analyse_address, write_bundle
from .selection import SelectionConfig
from .types import ScreenConfig

DAY_MS = 86_400_000


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="hlscan.triage")
    parser.add_argument("--limit", type=int, default=400, help="candidates to triage")
    parser.add_argument("--deep", type=int, default=25, help="how many to analyse fully")
    parser.add_argument("--window-days", type=int, default=90)
    parser.add_argument("--max-orders-per-day", type=float, default=120.0)
    parser.add_argument(
        "--max-fills-per-day",
        type=float,
        default=None,
        help="an extra ceiling on fills per day, off by default because a fill "
        "is an execution and one order can produce dozens of them",
    )
    parser.add_argument("--min-notional", type=float, default=0.0)
    parser.add_argument("--max-days-since-last-fill", type=float, default=30.0)
    parser.add_argument("--min-fills", type=int, default=25)
    parser.add_argument("--out", default="data/processed")
    parser.add_argument("--cache", default="data/raw/hl_leaderboard.json")
    parser.add_argument("--report", default="data/reports/triage.json")
    parser.add_argument("--workers", type=int, default=4)
    parser.add_argument("--min-pnl-all-time", type=float, default=250_000.0)
    parser.add_argument("--min-pnl-month", type=float, default=100_000.0)
    parser.add_argument("--min-account-value", type=float, default=25_000.0)
    parser.add_argument("--max-turnover-ratio", type=float, default=80.0)
    parser.add_argument("--min-trades", type=int, default=0)
    parser.add_argument("--min-episodes", type=int, default=20)
    parser.add_argument("--min-hold-hours", type=float, default=2.0)
    parser.add_argument(
        "--max-hold-hours",
        type=float,
        default=24.0 * 90.0,
        help="the longest measured hold a wallet may have",
    )
    parser.add_argument(
        "--leaderboard-max-age-s",
        type=float,
        default=0.0,
        help="how old the cached leaderboard may be; 0 forces a fresh download",
    )
    args = parser.parse_args(argv)

    api = HyperliquidAPI()
    print("fetching leaderboard...", flush=True)
    # A wallet can be closed out between the screen and the analysis, so the
    # leaderboard must be current. The default cache age is an hour, which is
    # long enough for that to happen.
    payload = api.leaderboard(Path(args.cache), max_age_s=args.leaderboard_max_age_s)

    config = ScreenConfig(
        min_pnl_all_time=args.min_pnl_all_time,
        min_pnl_month=args.min_pnl_month,
        min_account_value=args.min_account_value,
        max_turnover_ratio=args.max_turnover_ratio,
        limit=args.limit,
    )
    candidates = select_candidates(payload, config)
    addresses = [c.address for c in candidates]
    print(f"{len(addresses)} candidates after the leaderboard screen", flush=True)

    print("fast screen (one request per wallet)...", flush=True)
    screens = fast_screen_many(api, addresses, workers=args.workers)

    survivors = []
    for screen, candidate in zip(screens, candidates, strict=True):
        if not screen.ok:
            print(f"  {candidate.address} failed: {screen.error}", flush=True)
            continue
        if screen.orders_per_day > args.max_orders_per_day:
            continue
        if (
            args.max_fills_per_day is not None
            and screen.fills_per_day > args.max_fills_per_day
        ):
            continue
        if screen.notional < args.min_notional:
            continue
        if not screen.coins:
            continue
        # A wallet that stopped trading cannot be a live copy candidate, and
        # one that traded a handful of times over a year is not a systematic
        # book either. Both are rejected before the expensive pull.
        if screen.days_since_last_fill > args.max_days_since_last_fill:
            continue
        if screen.fills < args.min_fills:
            continue
        survivors.append((screen, candidate))

    survivors.sort(key=lambda pair: pair[0].orders_per_day)
    print(
        f"{len(survivors)} wallets place fewer than {args.max_orders_per_day:.0f} "
        "orders a day",
        flush=True,
    )

    deep = survivors[: args.deep]
    selection = SelectionConfig(
        min_trades=args.min_trades,
        min_episodes=args.min_episodes,
        max_orders_per_day=args.max_orders_per_day,
        max_fills_per_active_day=args.max_fills_per_day,
        min_median_hold_hours=args.min_hold_hours,
        max_median_hold_hours=args.max_hold_hours,
    )

    now = int(time.time() * 1000)
    start = now - args.window_days * DAY_MS

    results: list[dict] = []
    print(f"deep analysis on {len(deep)} wallets...", flush=True)
    for index, (screen, candidate) in enumerate(deep, start=1):
        # A wallet is analysed from many requests, so it can still fail on a
        # dropped connection after every one of them retried. Retrying the
        # wallet as a whole keeps a transient network fault from silently
        # dropping a candidate from the result.
        bundle = None
        last_error: Exception | None = None
        for attempt in range(3):
            try:
                bundle = analyse_address(
                    api,
                    candidate.address,
                    start_ms=start,
                    end_ms=now,
                    selection_config=selection,
                )
                break
            except Exception as exc:  # noqa: BLE001 - reported, then retried
                last_error = exc
                time.sleep(5.0 * (attempt + 1))
        if bundle is None:
            print(
                f"[{index}/{len(deep)}] {candidate.address} FAILED: {last_error}",
                flush=True,
            )
            continue
        write_bundle(bundle, args.out)
        features = bundle.features
        verdict = bundle.verdict
        sel = bundle.selection or {}
        print(
            f"[{index}/{len(deep)}] {candidate.address} "
            f"{'KEEP' if sel.get('passed') else 'drop'} "
            f"ep={features.n_episodes:>4} "
            f"fills/day={features.fills_per_active_day:>7.1f} "
            f"hold={features.median_episode_hold_hours:>8.2f}h "
            f"win={features.episode_win_rate:>6.1%} "
            f"pf={features.episode_profit_factor:>7.2f} "
            f"net={features.net_pnl:>12,.0f} "
            f"{verdict.label}/{verdict.archetype}",
            flush=True,
        )
        results.append(
            {
                "address": candidate.address,
                "passed": bool(sel.get("passed")),
                "selection_score": sel.get("score", 0.0),
                "selection_reasons": list(sel.get("reasons", [])),
                "selection_failures": list(sel.get("failures", [])),
                "fast_screen": screen.as_dict(),
                "leaderboard": {
                    "account_value": candidate.account_value,
                    "pnl_all_time": candidate.pnl_all_time,
                    "pnl_month": candidate.pnl_month,
                    "roi_month": candidate.roi_month,
                    "turnover_ratio": candidate.turnover_ratio,
                },
                "verdict": {
                    "label": verdict.label,
                    "bot_score": verdict.bot_score,
                    "human_score": verdict.human_score,
                    "archetype": verdict.archetype,
                    "confidence": verdict.confidence,
                    "reasons": list(verdict.reasons),
                },
                "notes": list(bundle.notes),
                "trade_count": features.n_trades,
                "n_episodes": features.n_episodes,
                "n_closed_episodes": features.n_closed_episodes,
                "n_open_episodes": features.n_open_episodes,
                "median_episode_hold_hours": features.median_episode_hold_hours,
                "min_episode_hold_hours": features.min_episode_hold_hours,
                "episode_win_rate": features.episode_win_rate,
                "episode_profit_factor": features.episode_profit_factor,
                "episode_size_cv": features.episode_size_cv,
                "net_pnl": features.net_pnl,
                "open_episode_pnl": bundle.features.net_pnl - sum(
                    t.net_pnl for t in bundle.trades
                ),
                "win_rate": features.win_rate,
                "profit_factor": features.profit_factor,
                "max_drawdown_usd": features.max_drawdown_usd,
                "median_hold_hours": features.median_hold_hours,
                "fills_per_active_day": features.fills_per_active_day,
            }
        )

    report = Path(args.report)
    report.parent.mkdir(parents=True, exist_ok=True)
    report.write_text(json.dumps(results, indent=2, default=str), encoding="utf-8")

    kept = sum(1 for r in results if r["passed"])
    print(f"\n{kept}/{len(results)} analysed wallets passed the behavioural filter")
    print(f"wrote {report}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
