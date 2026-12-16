# Swarm decisions — deep on-chain wallet recon

Goal: on 8 major chains, progressively discover 10 / 100 / 1000 / 2000 wallets, then fetch their tick-level on-chain transaction history over the past 2 years, and render logs modeled on the OKX simulation log template.

## 2026-12-16 D1 — 8 chains
The 8 chains are the 8 highest-activity chains already supported by the DEX-reverse registry:
`eth`, `bsc`, `base`, `arbitrum`, `polygon_pos`, `optimism`, `avax`, `solana`.
Rationale: engine adapters exist for all 8; zksync/scroll/linea/celo are smaller DEX venues.

## 2026-12-16 D2 — Shape A vs B
- Shape A (chosen): new TypeScript modules under `src/recon/` reusing `parseGeckoPool`, `parseGeckoTrade`, `fetchJson`, `ChainHistory`, `Store`, plus a `tools/recon.ts` CLI. Reuses tested parsers and store merge rules; stays in one language/toolchain.
- Shape B (rejected): standalone Python scrapers. Duplicates parsing/merge rules, drifts from repo schema.

## 2026-12-16 D3 — Discovery source and speed
GeckoTerminal v2 top pools + per-pool trades (one window up to 300 trades per pool; pagination broken upstream).
Discovery ranks unique wallets by total USD volume of observed trades, then trade count, then address.
Discovery MUST NOT resolve token decimals/prices: the trade JSON already carries `volume_in_usd`, and each token lookup costs a 7s paced Gecko call. Trade legs/decimals are left to the history stage.
Progressive tiers: targets `[10, 100, 1000, 2000]`; a tier is `reached` when unique wallets >= target, otherwise partial list is still returned and recorded.
Rate limits: pacing configurable via `RECON_GECKO_INTERVAL_MS` (default `GECKOTERMINAL_MIN_INTERVAL_MS` = 7000ms); per-pool failures are recorded and skipped. Data workers may lower pacing only with 429 backoff intact.

## 2026-12-16 D4 — History source and 2-year window
Use `ChainHistory` (Blockscout first, public RPC fallback; Solana adapter) per wallet, directly via `walletFlows` / `walletTransactions`.
Window: `sinceSec = now - 730 days` (configurable via CLI `--since-days`); `untilSec` defaults to fetch time.
Deep history MUST NOT call Gecko tokenInfo per flow: store the source's `decimals`, `symbol`, `usdValue` as-is (nullable USD). Pricing is a separate optional pass; throughput matters.
Store rows through existing `Store.upsertTrade` / `Store.upsertLeg`; source field uses existing `SourceId` union (`blockscout` for explorer/RPC/solana flows, matching `src/stages/history.ts`).
Per-wallet caps: `maxFlowPages`, `maxTxPages`, `maxRecords` (combined stored flows + txs). Coverage records `reachedSince` (source exhausted or oldest item <= sinceSec) and `truncated` (stopped at a cap before reaching since).
Resume: cursors persisted with scopes `recon-flows:<network>:<wallet>` and `recon-txs:<network>:<wallet>` after every page.

## 2026-12-16 D5 — Output artifacts
All data outputs go under `data/recon/` (gitignored):
- `data/recon/<network>/discovery.json` — TierDiscoveryReport
- `data/recon/<network>/recon.db` — SQLite store for that network (one writer per network)
- `data/recon/<network>/history/coverage.jsonl` — one WalletCoverage JSON per line
- `data/recon/<network>/logs/<network>__<address>.log` — per-wallet log
- `data/recon/<network>/logs/<network>__summary.log` — chain summary log
- `data/recon/<network>/summary.json` — worker rollup (written by CLI/report)
Disjoint ownership across chain workers: each worker owns only `data/recon/<network>/`.

## 2026-12-16 D6 — Log format (template analog)
Modeled on `模拟盘交易日志_OKX-DEMO-001_20261215-0343_至_20261216-0500.log`:
header block (`====`), title, source, window, generated-at UTC, 口径说明, 交易统计, 分类结论, then `【逐笔交易流水】` lines sorted by `blockTimestamp ASC, txHash ASC`.
Each event line: `[YYYY-MM-DD HH:mm:ss.SSS UTC] [成交] <network> <shortWallet> | tx=<hash> | block=<n> | method=<m> | side=<buy/sell> | pairing=<p> | <legs: in/out token symbol humanAmount usd> | fee=<native/usd> | source=<s>`.
Transactions with legs render one `[成交]` line plus leg details; legless stored trades render `[交易]`.
Verdict, when present in store: `分类结论: <classification> confidence <x.xx>` plus evidence lines.
Chain summary log: same header style with manifest table of wallets, rank, events, oldest/newest UTC, classification, log file.

## 2026-12-16 D7 — Ownership (Swarm 1: implementation)
- Captain owns: `.herd-swarm/**`, `.field-guide/**`, `.herd-dispatch/**`, final integration/merge decisions.
- `impl-discover` owns: `src/recon/discover.ts`, `test/recon-discover.test.ts`.
- `impl-history` owns: `src/recon/history.ts`, `test/recon-history.test.ts`.
- `impl-log` owns: `src/recon/log.ts`, `test/recon-log.test.ts`.
- `impl-cli` (serialized after merge) owns: `tools/recon.ts`, `test/recon-cli.test.ts`.
Do not edit existing `src/**` files unless reported as a blocking contract need.

## 2026-12-16 D8 — Swarm 2: data acquisition
8 chain data leaves (or paired chains per worker if limit) execute read-only code in the main tree and write only `data/recon/<network>/`. Tier order: discover 10 -> history tier 10 -> discover 100 -> history tier 100 -> discover 1000 -> history tier 1000 -> discover 2000 -> history tier 2000 as time/rate limits allow. Every tier attempt records coverage and errors; no silent skipping.
