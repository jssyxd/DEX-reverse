# Swarm round 7 — finish audit gaps and sync to GitHub

- [x] Audit 9834632..3f026c6 (`audit-round56`, 0 High, 6 Medium/Low)
- [x] impl-quote-tiers — stable > wrapped/native > major side tiers + tests
- [x] impl-solana-metadata — Jupiter metadata cache, liquidity/spam helpers, history/CLI wiring + tests
- [x] impl-solana-retry — 429/5xx retry/backoff, Retry-After, lower concurrency + tests
- [x] impl-audit-fixes — pretty JSON ledger, ledger scope guard, unmatched USD proportion, header-only table, best-effort cache writes, page in row errors + tests
- [x] Data verification on 8 chains: re-enrich quote tiers (0 errors), Solana symbol backfill (1104/1108 legs; 2 mints metadata has no symbol), Jupiter metadata cache 10/10 mints (5 fetched + 5 cached, 0 errors), price lake refreshed to 2026-12-17T16:00Z (12,614,594 sqlite rows; 11,827,211 series rows), avax price gap fixed, all 8 chains requirements missingAssets [].
- [x] Ledger + classify artifacts generated for 8 chains (`ledger.jsonl`, `ledger-summary.json`, `data-requirements.*`; `classify --exclude-non-trading` run against DBs; data ignored by git; backup at `data/recon-pre-round7-20261217/`).
- [ ] Docs/updates, full checks, commit and push to origin/main

## Checks
- `bun x tsc --noEmit` clean.
- `env -u ETHERSCAN_API_KEY bun test`: 351 pass / 0 fail (31 files).
- Live metadata command: 10 mints -> 5 fetched, 5 cached, 0 missing, 0 errors, 2 spamCandidates.
- Price lake manifest: invariants/coverage/price-series all passed; window end 2026-12-17T16:06Z.
- Note: another concurrent session is running tier-2000 history against `data/recon/*/recon.db`; data artifacts are local snapshots and data/ is gitignored.

## Decisions
See `.herd-swarm/decisions-round7.md` D31–D33.
