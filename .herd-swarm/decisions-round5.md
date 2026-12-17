# Round 5 — ledger/receipt reverse + public leaderboard sourcing

## Goal
- Finish the audit roadmap that can be built on the current recon facts:
  FIFO/weighted-cost ledger, unmatched outflows, open inventory, same-slot session
  summaries, and quote-tier handling.
- Advance the receipt/log-first two-token-leg decoder into stored swap evidence and
  wire it into the trade pipeline.
- Add a public-source sourcing module that normalizes candidate addresses found on
  DEX leaderboards/rankings/communities, scores them, and emits tier address files.

## Contracts (captain-frozen before implementation)

### C1 — `src/recon/ledger.ts` + `tools/recon.ts ledger`
Pure ledger over `TradeRecord[]` (ordered by blockTimestamp, txHash):
- output per wallet: `lots`/open inventory by token, realized PnL by token and total,
  `unmatchedOutflows` (out leg with no acquired inventory), closed position episodes
  with open/close timestamps + holding seconds + pnlUsd, `sessionSummaries` grouped
  by `(network, wallet, blockNumber)` with slot/session tx count and net legs,
  `periodBalances` at requested `asOf` timestamps (optional).
- Never fabricate USD: if an outgoing leg has no USD cost, realized PnL is `null` and
  a reason is recorded; transfer_in has zero/unknown cost explicit in output.
- Deterministic order; no DB writes unless `--persist` is explicitly requested.
- CLI: `ledger --network <net> --addresses-file <path> --db <path> [--out <dir>] [--since-days 730] [--limit n] [--offset n] [--as-of <unixSec>]`.
- Writes `ledger.jsonl` + `ledger-summary.json` when `--out` given; stdout one JSON line.

### C2 — `src/sourcing/` + `tools/leaderboard.ts`
Normalized candidate source ingestion:
- `SourceCandidate`: `network`, `address`, `sourceId`, `sourceUrl`, `rank?`,
  `pnlUsd?`, `roiPct?`, `volumeUsd?`, `winRate?`, `tradeCount?`, `label?`,
  `observedAt`, `raw`, `confidence`.
- Adapters: generic file CSV/JSON/JSONL with column mapping config, plus optional
  remote JSON adapter driven by a manifest entry (`url`, `jsonPath`, header/token env
  var name) that is fully injectable/pure-parse tested; never hard-code secrets.
- Manifest schema: `config/sourcing-sources.json` documents public DEX
  leaderboard/ranking/community sources and adapter kind; only entries that are
  implemented are runnable.
- `mergeCandidates()` dedupes by `(network, address)`, aggregates sources and picks
  deterministic best row; `selectTiers()` emits `tier-{10,100,1000,2000}.txt`
  sorted by deterministic score (source count, pnl/volume/win-rate, rank).
- CLI: `leaderboard --manifest <path> [--out <dir>] [--min-score n] [--network net]`
  supports `--input <csv|json|jsonl>` file override; stdout summary JSON.
- Research docs from 4 parallel research leaves feed the manifest but implementation
  must not depend on network at test time.

### C3 — receipt → swap evidence
- Extend `src/recon/receipt.ts`/new `src/recon/receipt-evidence.ts` so a decoded
  receipt can be converted to an evidence record: `txHash`, `blockNumber`, `wallet`,
  `action`, `swaps` (pool/protocol/token0/token1/amount0/amount1/logIndex),
  `legs`, `exchangeRate`, `source="receipt"`, `confidence`.
- Add `swap_evidence` table + store methods (additive, idempotent migration) and CLI
  path to decode a receipt into a given DB (`tools/receipt.ts --db <path>` or a
  `receipt` subcommand; avoid touching `tools/recon.ts` except if owned).
- Keep existing `tools/receipt.ts` behavior/tests; add V4/Sync/Deposit/Withdrawal
  decoding only if covered by tests; no guesses on unknown logs.

### C4 — classify airdrop screening
- Add optional filtering to `ClassifyStage` / `classify` so callers can exclude
  `passive_inbound`/`spam_airdrop`/`dust` trades (explicit option, default behavior
  unchanged), with tests; CLI `classify --exclude-airdrop` if tools/recon.ts is owned.

## Ownership (worktrees, disjoint)
- `r5-ledger`: `src/recon/ledger.ts`, `test/recon-ledger.test.ts`, `tools/recon.ts`,
  `test/recon-ledger-cli.test.ts`, `docs/recon-ledger.md`.
- `r5-sourcing`: `src/sourcing/**`, `tools/leaderboard.ts`, `test/sourcing*.test.ts`,
  `config/sourcing-sources.json`, `docs/sourcing.md`.
- `r5-receipt`: `src/recon/receipt.ts`, `src/recon/receipt-evidence.ts`,
  `src/sources/evm-receipt.ts`, `src/store/store.ts`, `tools/receipt.ts`,
  `test/recon-receipt.test.ts`, `docs/receipt-evidence.md`.
- `r5-classify`: `src/stages/classify.ts`, `test/classify.test.ts` (if present),
  `src/recon/requirements.ts`, `test/recon-requirements.test.ts`.
- Research leaves (read-only code): write only `research/leaderboard-*.md`.

Captain owns `.herd-swarm/*`, final integration, docs/README, push.
