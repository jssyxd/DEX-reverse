# Swarm round 5 status (2026-12-17)

## Research (read-only, 4 leaves, all completed)
- [x] r5-lb-web — `research/leaderboard-web.md` (37 sources, live probes, keyless APIs + SSR boards)
- [x] r5-lb-social — `research/leaderboard-social.md` (X/Reddit/Telegram/KolScan/OKX/competitions/GitHub/CN)
- [x] r5-lb-repos — `research/leaderboard-opensource.md` (GitHub/SDK/skills survey)
- [x] r5-lb-data — `research/leaderboard-datasets.md` (Dune/Kaggle/HuggingFace/API datasets)
- [x] synthesis — `research/leaderboard-synthesis.md`

## Implementation (worktree leaves)
- [x] r5-classify — `excludeNonTrading` option + shared predicate; merged; 9+3 tests
- [x] r5-receipt — receipt wallet resolution + deterministic evidence + `swap_evidence` store + `--db`; merged; 28 tests
- [x] r5-ledger — FIFO ledger, episodes, unmatched outflows, sessions, as-of balances + CLI; merged; 25 tests
- [x] r5-sourcing — normalized sourcing module, file/json-api adapters, merge/score/tiers, CLI; merged; 41 tests
- [x] r5-sourcing2 — html adapter, verified live manifest (Hyperliquid, Binance Web3, Orderly, Thrive, SolanaTracker, DexTrading, Subglow, uwuu, KolScan, Openchainbench, OKX), Dune workflow; merged; 52 sourcing tests
- [x] captain integration — `classify --exclude-non-trading` CLI flag; README/docs/synthesis; verification

## Checks
- `bun x tsc --noEmit` passed after merges
- `env -u ETHERSCAN_API_KEY bun test` 289 pass / 0 fail (29 files) before final docs/CLI flag; rerun after final edits
- `tools/recon.ts ledger` live smoke on optimism tier-10: 4,403 trades, 1,305 positions, 786 closed, 519 open; `/tmp/ledger-opt/ledger.jsonl` + summary
- `tools/leaderboard.ts` live smoke: Binance Solana 20 candidates, Orderly 50, Thrive Photon 100, OKX 14; 0 errors
- Remaining: README/docs commit push; optional keyed adapters and HTML metric extraction
