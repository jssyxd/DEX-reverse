# Social / community address exports

The sourcing module accepts local exports from any community once they are
normalized to CSV, JSON, or JSONL. Public pages with SSR tables can also be
fed through the manifest `html` adapter.

## Supported input shapes

| Source type | Feed to CLI as | Notes |
| --- | --- | --- |
| Telegram public preview / saved post | CSV or JSON with `address`, `network`, optional metrics | Never scrape private groups or bypass login |
| Reddit table (`r/copy_trade` etc.) | CSV export of the Markdown table | Keep `address`, `pnlUsd`, `roiPct`, `winRate`, `tradeCount`, `network` columns when present |
| GitHub address list (README / JSON) | CSV/JSONL or convert markdown table to CSV | Use `mapping` in `--config` when headers differ |
| Dune / Kaggle download | CSV/JSON | Add `sourceUrl` in `--config` for provenance |
| Public SSR leaderboard page | Manifest `html` entry or saved HTML via a file adapter | Existing HTML adapter extracts addresses; table metrics are parsed when configured |

## Example: CSV export

```bash
bun run tools/leaderboard.ts \
  --input examples/sourcing/community-sample.csv \
  --config examples/sourcing/community-config.json \
  --out ./data/sourcing/social
```

`community-config.json` maps non-canonical headers and sets the default
network/source metadata. Keep `verified: false` for social claims until the
address is checked by `recon history` / `recon requirements` / `ledger`.

## Example: GitHub JSON list

```bash
bun run tools/leaderboard.ts \
  --input examples/sourcing/github-addresses.json \
  --config examples/sourcing/github-config.json \
  --out ./data/sourcing/github
```

## Review policy

- Social metrics are claims, not proof. They rank candidates for further
  on-chain checks; they do not prove copy-tradability.
- Do not mix claimed PnL with ledger PnL without labeling the source.
- Exclude contract addresses, routers, pools, MEV/farming addresses, and
  addresses with no recent independent trades during the recon review.
- Respect each platform's terms, robots rules, and rate limits; never use
  credentials or private data not intended for public consumption.
