"""Write the findings: the wallets that survived, with their evidence.

    python -m hlscan.findings --report data/reports/triage.json

The report is deliberately plain. Every number in it comes from the API and
can be re-derived with the commands it lists. Where the data does not support
a conclusion, the report says so instead of dressing it up.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any


def _fmt_usd(value: float) -> str:
    return f"{value:,.0f}"


def _row(wallet: dict[str, Any]) -> str:
    verdict = wallet.get("verdict", {})
    return (
        f"| `{wallet['address']}` | {wallet.get('net_pnl', 0):,.0f} | "
        f"{wallet.get('win_rate', 0):.1%} | {wallet.get('n_episodes', 0)} | "
        f"{wallet.get('trade_count', 0)} | "
        f"{wallet.get('median_hold_hours', 0):.1f} | "
        f"{wallet.get('fills_per_active_day', 0):.0f} | "
        f"{verdict.get('label', '?')} | {verdict.get('archetype', '?')} |"
    )


def build(report: list[dict[str, Any]]) -> str:
    passed = [w for w in report if w.get("passed")]
    lines: list[str] = []
    lines.append("# Findings")
    lines.append("")
    lines.append(
        f"{len(report)} wallets analysed, {len(passed)} passed the behavioural "
        f"filter."
    )
    lines.append("")

    lines.append("## Wallets that passed")
    lines.append("")
    if passed:
        lines.append("| Address | Net PnL (USD) | Win rate | Episodes | Round trips | Median hold (h) | Fills/day | Verdict | Archetype |")
        lines.append("| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |")
        for wallet in sorted(passed, key=lambda w: -w.get("net_pnl", 0)):
            lines.append(_row(wallet))
    else:
        lines.append("None. Every candidate failed at least one filter; the "
                     "reasons are below.")
    lines.append("")

    lines.append("## Why the others were dropped")
    lines.append("")
    lines.append("| Address | Net PnL (USD) | Reason |")
    lines.append("| --- | ---: | --- |")
    for wallet in sorted(report, key=lambda w: -w.get("net_pnl", 0)):
        if wallet.get("passed"):
            continue
        failures = wallet.get("selection_failures", []) or ["no reason recorded"]
        lines.append(
            f"| `{wallet['address']}` | {wallet.get('net_pnl', 0):,.0f} | "
            f"{failures[0]} |"
        )
    lines.append("")

    lines.append("## How to reproduce")
    lines.append("")
    lines.append("```bash")
    lines.append("# the leaderboard screen and the cheap per-wallet screen")
    lines.append("python -m hlscan.triage --limit 400 --deep 40")
    lines.append("")
    lines.append("# the full analysis and the report of one wallet")
    lines.append("python -m hlscan.report --address 0xADDRESS")
    lines.append("")
    lines.append("# the trading rules behind a wallet")
    lines.append("python -m hlscan.strategy --address 0xADDRESS")
    lines.append("")
    lines.append("# check the reconstructed PnL against the exchange's own numbers")
    lines.append("python scripts/audit_pnl.py 0xADDRESS")
    lines.append("```")
    lines.append("")
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="hlscan.findings")
    parser.add_argument("--report", default="data/reports/triage.json")
    parser.add_argument("--out", default="data/reports/FINDINGS.md")
    args = parser.parse_args(argv)

    source = Path(args.report)
    if not source.exists():
        print(f"no report at {source}", file=sys.stderr)
        return 1
    payload = json.loads(source.read_text())

    text = build(payload)
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(text, encoding="utf-8")
    print(f"wrote {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
