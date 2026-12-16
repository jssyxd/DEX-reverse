# Swarm round 3 — recon logs → detailed trade records + OKX/Binance history backfill

## Wave A
- [x] r-enrich-research — report `research/recon-enrichment-research.md` (saved from job result)
- [x] r-data-research — report `research/market-history-research.md` (saved from job result)
- [x] impl-enrich-core — `src/recon/enrich.ts`, `src/store/store.ts`, `test/recon-enrich.test.ts` merged 4c5790e (+fix1 address allowlists etc.)
- [x] impl-native-sources — `src/sources/native-history.ts`, `test/native-history.test.ts` merged 4c5790e (+fix1 Blockscout)
- [x] data-lake-backfill — `iflow/database/scripts/fetch_recon_market_history.py`, raw + governed parquet + `price_bars.sqlite` (manifest/AAVE finalized by data-lake-fix)
- [x] review-enrich — findings `review-enrich` fixed by:
- [x] fix-enrich-core2 + fix-native-cli2 merged 1e533af (native retry merge, volume fallback removal, side rules, price schema, internalComplete, empty-result errors, receipt status check, price-db requirement, pacing, cursor noNative)
- [x] fix-perf merged 485530f (binary price series lookup, selective RPC hints, batch 100 + early abort)

## Wave B (in progress)
- [ ] data-lake-fix — AAVE 11th asset, OKX confirm=0 exclusion, fast sqlite verify, coverage assertions, manifest (`/tmp/data_lake_run1.log`)
- [ ] data-lake-series — `price_series/<ASSET>.f64` companion binaries
- [ ] data-recon-enrich2 — run enrich on 8 chains (data/recon/*) + verify/idempotence/report

## Notes
- Laya MCP tools unavailable in session tool inventory; skipped (fail-fast per skill).
- Worker kind: omp only (pi stalled at boot, codex unauthenticated, claude not logged in).
- `herdr-dispatch watch` fails here (`herdr agent list` timeout); per-job `result --refresh` used.
