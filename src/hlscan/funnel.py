"""The discovery funnel: a wide net over the leaderboard, then a behavioural filter.

Run it as a module:

    python -m hlscan.funnel --limit 120 --window-days 90

Stage one screens the official leaderboard for profitable accounts that traded
recently. Stage two pulls their fills, reconstructs their trades, computes
their fingerprint and applies the behavioural filter. The output is a table of
the wallets that actually look like systematic, long-horizon, profitable books,
with the evidence for each one.

Progress is printed as it goes, because the stage-two work is network bound.
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

from .api import HyperliquidAPI
from .leaderboard import select_candidates
from .pipeline import analyse_address, write_bundle
from .selection import SelectionConfig
from .types import ScreenConfig

DAY_MS = 86_400_000


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="hlscan.funnel")
    parser.add_argument("--limit", type=int, default=120, help="candidates to analyse")
    parser.add_argument("--window-days", type=int, default=90)
    parser.add_argument("--out", default="data/processed")
    parser.add_argument("--cache", default="data/raw/hl_leaderboard.json")
    parser.add_argument("--min-pnl-all-time", type=float, default=1_000_000.0)
    parser.add_argument("--min-pnl-month", type=float, default=250_000.0)
    parser.add_argument("--min-account-value", type=float, default=50_000.0)
    parser.add_argument("--max-turnover-ratio", type=float, default=60.0)
    parser.add_argument("--min-trades", type=int, default=30)
    parser.add_argument("--max-orders-per-day", type=float, default=400.0)
    parser.add_argument("--min-hold-hours", type=float, default=2.0)
    parser.add_argument("--report", default="data/reports/funnel.json")
    args = parser.parse_args(argv)

    api = HyperliquidAPI()
    print("fetching leaderboard...", flush=True)
    payload = api.leaderboard(Path(args.cache))

    config = ScreenConfig(
        min_pnl_all_time=args.min_pnl_all_time,
        min_pnl_month=args.min_pnl_month,
        min_account_value=args.min_account_value,
        max_turnover_ratio=args.max_turnover_ratio,
        limit=args.limit,
    )
    candidates = select_candidates(payload, config)
    print(f"{len(candidates)} candidates after the leaderboard screen", flush=True)

    selection = SelectionConfig(
        min_trades=args.min_trades,
        max_orders_per_day=args.max_orders_per_day,
        min_median_hold_hours=args.min_hold_hours,
    )

    now = int(time.time() * 1000)
    start = now - args.window_days * DAY_MS

    results: list[dict] = []
    passed = 0
    for index, candidate in enumerate(candidates, start=1):
        try:
            bundle = analyse_address(
                api, candidate.address, start_ms=start, end_ms=now, selection_config=selection
            )
        except Exception as exc:  # one bad wallet must not stop the funnel
            print(f"[{index}/{len(candidates)}] {candidate.address} FAILED: {exc}", flush=True)
            continue

        write_bundle(bundle, args.out)
        sel = bundle.selection or {}
        ok = bool(sel.get("passed"))
        passed += int(ok)
        features = bundle.features
        verdict = bundle.verdict
        print(
            f"[{index}/{len(candidates)}] {candidate.address} "
            f"{'KEEP' if ok else 'drop'} "
            f"trades={features.n_trades:>4} "
            f"fills/day={features.fills_per_active_day:>8.1f} "
            f"hold={features.median_hold_hours:>7.2f}h "
            f"win={features.win_rate:>6.1%} "
            f"net={features.net_pnl:>13,.0f} "
            f"{verdict.label}/{verdict.archetype}",
            flush=True,
        )
        results.append(
            {
                "address": candidate.address,
                "passed": ok,
                "selection_score": sel.get("score", 0.0),
                "selection_reasons": sel.get("reasons", []),
                "selection_failures": sel.get("failures", []),
                "leaderboard": {
                    "account_value": candidate.account_value,
                    "pnl_all_time": candidate.pnl_all_time,
                    "pnl_month": candidate.pnl_month,
                    "roi_month": candidate.roi_month,
                    "turnover_ratio": candidate.turnover_ratio,
                },
                "features": vars(features) if hasattr(features, "__dict__") else {},
                "verdict": {
                    "label": verdict.label,
                    "bot_score": verdict.bot_score,
                    "human_score": verdict.human_score,
                    "archetype": verdict.archetype,
                    "confidence": verdict.confidence,
                    "reasons": list(verdict.reasons),
                },
                "notes": list(bundle.notes),
            }
        )

    report = Path(args.report)
    report.parent.mkdir(parents=True, exist_ok=True)
    report.write_text(json.dumps(results, indent=2, default=str), encoding="utf-8")

    print(f"\n{passed}/{len(results)} wallets passed the behavioural filter", flush=True)
    print(f"wrote {report}", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
