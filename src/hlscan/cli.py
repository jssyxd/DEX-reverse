"""Command line interface for the wallet scanner.

    hlscan scan      -- screen the leaderboard, pull fills, analyse each address
    hlscan report   -- render a markdown report from saved bundles
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

from .api import HyperliquidAPI
from .dashboard import render_dashboard
from .leaderboard import parse_leaderboard, screen
from .pipeline import analyse_candidates, write_bundle
from .types import ScreenConfig

DEFAULT_CACHE = Path("data/raw/hl_leaderboard.json")
DEFAULT_OUT = Path("data/processed")


def _cmd_scan(args: argparse.Namespace) -> int:
    api = HyperliquidAPI()
    cache = Path(args.cache) if args.cache else DEFAULT_CACHE
    print(f"fetching leaderboard (cached at {cache})...", flush=True)
    payload = api.leaderboard(cache)

    # The address filter runs BEFORE the screen limit. An address the operator
    # names explicitly must be analysed whatever it ranks, so the screen sees
    # only the requested rows and its limit can never drop one of them.
    wanted = {a.lower() for a in args.addresses} if args.addresses else set()
    all_rows = parse_leaderboard(payload)
    rows = [row for row in all_rows if row.address in wanted] if wanted else all_rows

    config = ScreenConfig(
        min_pnl_all_time=args.min_pnl_all_time,
        min_pnl_month=args.min_pnl_month,
        min_account_value=args.min_account_value,
        max_turnover_ratio=args.max_turnover_ratio,
        min_roi_month=args.min_roi_month,
        limit=max(args.limit, len(wanted)) if wanted else args.limit,
    )
    candidates = screen(rows, config)
    print(f"{len(candidates)} candidate(s) passed screening", flush=True)

    if wanted:
        matched = {candidate.address for candidate in candidates}
        known = {row.address for row in all_rows}
        for address in sorted(wanted - matched):
            if address in known:
                print(f"requested address {address} did not pass screening", file=sys.stderr)
            else:
                print(f"requested address {address} is not in the leaderboard", file=sys.stderr)
        if not candidates:
            print("no candidate matched the requested addresses", file=sys.stderr)
            return 1

    if args.list_only:
        for candidate in candidates:
            print(
                f"{candidate.address}  score={candidate.score:6.2f}  "
                f"allTime={candidate.pnl_all_time:,.0f}  month={candidate.pnl_month:,.0f}  "
                f"turnover={candidate.turnover_ratio:.1f}x"
            )
        return 0

    out_dir = Path(args.out)
    bundles = analyse_candidates(
        api, candidates, window_days=args.window_days, progress=True
    )
    for bundle in bundles:
        path = write_bundle(bundle, out_dir)
        print(f"wrote {path}", flush=True)
    return 0


def _cmd_report(args: argparse.Namespace) -> int:
    out_dir = Path(args.out)
    paths = sorted(out_dir.glob("*.json"))
    if not paths:
        print(f"no bundles found under {out_dir}", file=sys.stderr)
        return 1

    rows = []
    for path in paths:
        data = json.loads(path.read_text(encoding="utf-8"))
        features = data["features"]
        verdict = data["verdict"]
        rows.append((data["address"], features, verdict, data))

    lines = ["# Hyperliquid wallet scan", ""]
    lines.append(f"{len(rows)} address(es) analysed.")
    lines.append("")
    lines.append("| address | verdict | bot | human | archetype | trades | win rate | net pnl | funding | net incl funding | med hold |")
    lines.append("|---|---|---|---|---|---|---|---|---|---|---|")
    for address, features, verdict, _ in rows:
        lines.append(
            f"| `{address}` | {verdict['label']} | {verdict['bot_score']:.0f} | "
            f"{verdict['human_score']:.0f} | {verdict['archetype']} | {features['n_trades']} | "
            f"{features['win_rate']:.1%} | {features['net_pnl']:,.0f} | "
            f"{features.get('funding_pnl', 0.0):,.0f} | "
            f"{features.get('net_pnl_including_funding', features['net_pnl']):,.0f} | "
            f"{features['median_hold_hours']:.1f}h |"
        )
    lines.append("")

    for address, features, verdict, data in rows:
        lines.append(f"## `{address}`")
        lines.append("")
        lines.append(f"**Verdict:** {verdict['label']} (bot {verdict['bot_score']:.0f}, "
                     f"human {verdict['human_score']:.0f}, confidence {verdict['confidence']:.2f})")
        lines.append("")
        lines.append(f"**Archetype:** {verdict['archetype']}")
        lines.append("")
        for reason in verdict.get("reasons", []):
            lines.append(f"- {reason}")
        lines.append("")
        for note in data.get("notes", []):
            lines.append(f"> note: {note}")
        lines.append("")

    text = "\n".join(lines)
    if args.output:
        Path(args.output).write_text(text, encoding="utf-8")
        print(f"wrote {args.output}")
    else:
        print(text)
    return 0


def _cmd_dashboard(args: argparse.Namespace) -> int:
    out_dir = Path(args.out)
    paths = sorted(out_dir.glob("*.json"))
    if not paths:
        print(f"no bundles found under {out_dir}", file=sys.stderr)
        return 1
    path = render_dashboard(paths, Path(args.output))
    print(f"wrote {path} ({len(paths)} wallets)")
    return 0


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="hlscan")
    sub = parser.add_subparsers(dest="command", required=True)

    scan = sub.add_parser("scan", help="screen the leaderboard and analyse addresses")
    scan.add_argument("--cache", default=None, help="leaderboard cache path")
    scan.add_argument("--out", default=str(DEFAULT_OUT))
    scan.add_argument("--limit", type=int, default=10, help="max candidates to analyse")
    scan.add_argument("--window-days", type=int, default=90)
    scan.add_argument("--list-only", action="store_true", help="print candidates and exit")
    scan.add_argument(
        "--addresses",
        nargs="*",
        default=None,
        help="analyse these addresses whatever they rank; each one must still pass screening",
    )
    scan.add_argument("--min-pnl-all-time", type=float, default=1_000_000.0)
    scan.add_argument("--min-pnl-month", type=float, default=250_000.0)
    scan.add_argument("--min-account-value", type=float, default=50_000.0)
    scan.add_argument("--max-turnover-ratio", type=float, default=60.0)
    scan.add_argument("--min-roi-month", type=float, default=0.05)
    scan.set_defaults(func=_cmd_scan)

    report = sub.add_parser("report", help="render a markdown report from saved bundles")
    report.add_argument("--out", default=str(DEFAULT_OUT))
    report.add_argument("--output", default=None, help="write to this file instead of stdout")
    report.set_defaults(func=_cmd_report)

    dash = sub.add_parser(
        "dashboard", help="render the saved bundles as one self-contained HTML page"
    )
    dash.add_argument("--out", default=str(DEFAULT_OUT))
    dash.add_argument("--output", default="data/dashboard.html")
    dash.set_defaults(func=_cmd_dashboard)

    args = parser.parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
