"""Reconcile the reconstructed trade PnL against the exchange's booked PnL.

The exchange books realised PnL on the fill that closes a position. A correct
reconstruction must account for every booked dollar: closed episodes plus the
PnL booked on episodes that are still open at the end of the window.

This script caches the raw fills so the reconciliation can be re-run offline
while the network is busy.

    python scripts/audit_pnl.py ADDRESS [--window-days 90]
"""

from __future__ import annotations

import argparse
import json
import sys
from collections import defaultdict
from pathlib import Path

sys.path.insert(0, "src")

from hlscan.api import HyperliquidAPI  # noqa: E402
from hlscan.lifecycle import reconstruct  # noqa: E402

DAY_MS = 86_400_000


def load_fills(api: HyperliquidAPI, address: str, start_ms: int, end_ms: int) -> list:
    cache = Path("data/raw/fills_cache")
    cache.mkdir(parents=True, exist_ok=True)
    path = cache / f"{address}_{start_ms}_{end_ms}.json"
    from dataclasses import asdict

    from hlscan.types import Fill

    if path.exists():
        raw = json.loads(path.read_text())
        return [Fill(**f) if isinstance(f, dict) else f for f in raw]
    raw = api.fills_between(address, start_ms, end_ms)
    path.write_text(json.dumps([asdict(f) for f in raw]))
    return raw


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("address")
    parser.add_argument("--window-days", type=int, default=90)
    args = parser.parse_args(argv)

    import time

    now = int(time.time() * 1000)
    start = now - args.window_days * DAY_MS
    api = HyperliquidAPI()
    fills = load_fills(api, args.address, start, now)

    booked = defaultdict(float)
    for f in fills:
        booked[f.coin] += f.closed_pnl
    total_booked = sum(booked.values())

    report = reconstruct(fills)
    recon = defaultdict(float)
    for t in report.trades:
        recon[t.coin] += t.net_pnl
    # The PnL the exchange booked on the episodes still open at the end of the
    # window belongs to the wallet's result even though it is not a closed
    # round trip.
    recon["<still open>"] += report.open_pnl
    total_recon = sum(recon.values())

    print(f"address        {args.address}")
    print(f"fills          {len(fills)}")
    print(f"trades         {len(report.trades)}")
    print(f"gaps           {len(report.gaps)}")
    print(f"booked total   {total_booked:,.4f}")
    print(f"reconstructed  {total_recon:,.4f}")
    print(f"unaccounted    {total_recon - total_booked:,.4f}")
    print(f"open episodes  {report.open_pnl:,.4f}")
    print()
    print(f"{'coin':<14}{'booked':>16}{'reconstructed':>16}{'diff':>16}")
    for coin in sorted(set(booked) | set(recon)):
        if coin == "<still open>":
            continue
        b, r = booked[coin], recon[coin]
        flag = "  <-- MISMATCH" if abs(r - b) > 1.0 else ""
        print(f"{coin:<14}{b:>16,.2f}{r:>16,.2f}{r - b:>16,.2f}{flag}")
    for gap in report.gaps[:5]:
        print(f"\ngap: {gap[:200]}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
