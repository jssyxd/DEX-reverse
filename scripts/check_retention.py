"""Check whether the analysed wallets still return their fills.

The triage pulls the fills of a wallet and analyses them. If the wallet is
closed out between the pull and the report, the report cannot be reproduced.
This script re-queries a sample and says how many are still there.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, "src")

from hlscan.api import HyperliquidAPI  # noqa: E402


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--report", default="data/reports/triage.json")
    parser.add_argument("--sample", type=int, default=15)
    args = parser.parse_args(argv)

    payload = json.loads(Path(args.report).read_text())
    api = HyperliquidAPI()

    lost = 0
    checked = 0
    for entry in payload[: args.sample]:
        address = entry["address"]
        seen = entry.get("fast_screen", {}).get("fills", 0)
        now = len(api.info({"type": "userFills", "user": address}))
        checked += 1
        if seen > 0 and now == 0:
            lost += 1
            print(f"  {address}: screen saw {seen} fills, now {now}  LOST")
        else:
            print(f"  {address}: screen saw {seen}, now {now}")

    print(f"\n{lost}/{checked} no longer return their fills")
    return 0


if __name__ == "__main__":
    sys.exit(main())
