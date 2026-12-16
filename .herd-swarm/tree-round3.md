# Swarm round 3 — recon logs → detailed trade records + OKX/Binance history backfill

## Wave A
- [x] r-enrich-research — `research/recon-enrichment-research.md`
- [x] r-data-research — `research/market-history-research.md`
- [x] impl-enrich-core — `src/recon/enrich.ts`, `src/store/store.ts`, tests (merged 4c5790e)
- [x] impl-native-sources — `src/sources/native-history.ts`, tests (merged 4c5790e)
- [x] data-lake-backfill — `iflow/database/scripts/fetch_recon_market_history.py`, raw + governed parquet + sqlite
- [x] review-enrich — findings fixed by fix-enrich-core2 + fix-native-cli2 (1e533af)
- [x] fix-perf — binary price series lookup, selective RPC hints, batch 100 (485530f)

## Wave B
- [x] data-lake-fix — AAVE 11th asset, OKX confirm=0 exclusion, coverage assertions, sqlite 12,598,192 rows (1.17GB)
- [x] data-series — price_series/*.f64 (11 files, 188,972,944 bytes; 55/55 sample checks), manifest invariants/coverage/price-series all passed
- [x] data-recon-enrich2 — 8 chains enriched (`trade-records.jsonl`, `enrichment.jsonl`, logs, report.md); all 80 wallets complete; inverse rerun polygon 0 updates + identical sha256
- [x] docs — `docs/recon-enrichment.md`, README pointer, field-guide surprises (7a05e70, 5aa222a)

## Notes
- Laya MCP tools unavailable in session tool inventory; skipped (fail-fast).
- Worker kind: omp only (pi stalled at boot, codex unauthenticated, claude not logged in).
- `herdr-dispatch watch` fails here (`herdr agent list` timeout); per-job `result --refresh` used.
- Final checks: `bun x tsc --noEmit` clean; `env -u ETHERSCAN_API_KEY bun test` 156 pass / 0 fail (18 files).
