# Round 4 — audit against Gemini review + data-augmentation workflow

Date: 2026-12-17 UTC. Captain decisions. Read-only for workers.

## Audit summary (evidence on current working tree)

Verified against current `data/recon/*` and code:
- Side semantics are **inverted** in `src/recon/enrich.ts` and its tests:
  currently `inQuote && outNonQuote => buy`; standard wallet semantics (and Gemini)
  are `outQuote && inNonQuote => buy`, `inQuote && outNonQuote => sell`. Real Solana
  tx `41pjXLSd...` (receives token, pays SOL) is marked sell; `4vhTekhM...`
  (pays tokens, receives SOL) is marked buy. Must fix and re-run forced enrichment.
- `log.ts` labels every leg-bearing trade `[成交]`, ignores action/side/dust; no
  human-readable 买入/卖出/转入/转出/垃圾尘埃 labels.
- `solana.ts` hardcodes `symbol: null` for token/native legs and `method: null` for
  tx; no program-id/protocol extraction. `history.ts` source fallback is
  chain-aware (`solana`) and actual data shows `etherscan`/`solana` correctly, but
  `log.ts` header source string still says Blockscout/public RPC for Solana.
- Sample quality: current eth has 9/10 wallets with zero paired leg-trades
  (`b36c` 396/396 in-only, `58a4` 336/336 in-only); polygon 5/10, optimism 5/10,
  arbitrum 10/10, bsc 9/10, base 8/10, avax 8/9. No eligibility pre-screen exists.
- Data-augmentation: Round 3 already switched to 11 anchor series + swap-leg USD
  propagation (Binance/OKX 2y, `price_series/*.f64`), so "all BLOCKED on micro-cap
  OHLCV" is stale; however there is no explicit post-history requirements/coverage
  audit step, no pricing provenance in records, and no CLI output telling which
  anchors/historical prices are needed and whether coverage exists.
- Valid remaining Gemini gaps: token names/metadata for Solana, protocol labels,
  dust/spam filtering, eligibility screening, FIFO/PnL and unmatched-outflow ledger
  (ledger is future work, not this round).

## D26 — Side semantics (fix)

Wallet perspective with legs' `in` = wallet received, `out` = wallet sent:
- quote (stable or native/wrapped major per `QUOTE_ASSETS`) **out** + non-quote **in**
  => `buy` (wallet gives quote to acquire token).
- quote **in** + non-quote **out** => `sell` (wallet gives token to receive quote).
- both conditions or neither => `null` (ambiguous/quote↔quote).
- Existing source-provided side still wins; wrap_unwrap stays `side=null`.
Update `src/recon/enrich.ts`, docs/comments, `research` note wording if needed,
and all tests (`test/recon-enrich.test.ts`, `test/recon-enrich-cli.test.ts`).
Existing real data must be re-enriched with `--force` after merge.

## D27 — Record provenance + semantic flags (additive)

`EnrichedLeg` gains:
`usdSource: "provided" | "stable" | "series" | "swap_implied" | null`
- `provided`: leg had a non-null USD value before this enrichment pass.
- `stable`: valued via address-verified stablecoin (USD=1).
- `series`: valued via `openPriceDb` canonical asset price at trade ts.
- `swap_implied`: copied from the opposing fully-priced side of a swap.
- `null`: unpriced or zero-decimals guard.

`EnrichedTradeRecord` gains `flags: TradeFlag[]` where
`TradeFlag = "dust" | "passive_inbound" | "spam_airdrop"`:
- `dust`: all legs have human amount <= 1e-6 (e.g. 1 lamport = 1e-9 SOL).
- `passive_inbound`: `action === "transfer_in"` and no `method` and
  (`network === "solana"` or `feeNative === null`).
- `spam_airdrop`: `passive_inbound` and any leg symbol matches a suspicious ad/URL
  pattern (`/https?:\/\/|www\.|\.com|\.io|\.in|verify|claim|eligible|airdrop|t\.me\//i`).
`action` union stays as-is (swap/transfer_in/transfer_out/wrap_unwrap/unknown).
Export a pure helper from `src/recon/enrich.ts` (frozen signature):
```ts
export interface SemanticLegInput {
  direction: "in" | "out";
  token: TokenAddress | null;
  symbol: string | null;
  decimals: number;
  amountBaseUnits: bigint | string;
}
export type TradeAction = "swap" | "transfer_in" | "transfer_out" | "wrap_unwrap" | "unknown";
export type TradeFlag = "dust" | "passive_inbound" | "spam_airdrop";
export function deriveTradeSemantics(
  network: Network,
  legs: SemanticLegInput[],
  context?: { method?: string | null; feeNative?: bigint | null },
): { action: TradeAction; side: "buy" | "sell" | null; flags: TradeFlag[] };
```
`enrichOneTrade` uses this helper (no duplicate rules); `log.ts` imports it to render
human-readable labels and stats.

## D28 — Solana source metadata (fix)

`src/sources/solana.ts`:
- Parse top-level + inner instruction program ids from `getTransaction` jsonParsed
  payload (`transaction.message.instructions[]` with `programId` or `programIdIndex`
  into accountKeys; innerInstructions groups). Store as `ParsedTransaction.programs:
  string[]` (unique, order preserved).
- Map well-known program ids to protocol labels (Jupiter, Pump.fun, Raydium AMM/CLMM,
  Orca, Meteora, System, Token, Associated Token, ComputeBudget); `walletTransactions`
  sets `method` to the first protocol label when the wallet is the fee payer and
  programs exist, else null (passive airdrops keep null). Use raw program id fallback
  when no known label.
- Symbol map for known mints in `mintMovements`: WSOL mint -> "WSOL", USDC/USDT mints
  -> "USDC"/"USDT"; native SOL leg `symbol: "SOL"`. Unknown mints stay null.
- Keep existing parser fallbacks/tests; add tests with synthetic jsonParsed
  instructions and known mints.

## D29 — Data requirements & eligibility workflow (new)

Goal: after on-chain history, explicitly derive what external data is needed and
verify it, rather than assuming. New `src/recon/requirements.ts` + CLI command
`requirements` in `tools/recon.ts`.

`requirements` flags:
```
requirements --network <net> --addresses-file <path> --db <path>
  [--since-days 730] [--limit <n>] [--offset <n>]
  [--price-db <path>] [--out <dir>]
```
- Reads trades in window (`store.listTradesInWindow`), no DB writes.
- Per-wallet screening (Gemini step 1):
  `records`, `pairedSwaps`, `inOnly`, `outOnly`, `activeTxCount`
  (`method !== null || nonce !== null || (network !== "solana" && feeNative !== null)`),
  `pairedRatio`, `activeRatio`, `suspiciousAirdropCount` (reuse symbol regex or
  semantic flags if available; module must compile alone),
  `classification`: `trader_candidate` if activeTxCount >= 10 && pairedRatio >= 0.2,
  else `airdrop_noise` if pairedSwaps === 0 && inOnly > 0, else `low_activity`.
- Asset/price requirements:
  - classify legs using existing `canonicalAsset`, `isStableToken`,
    `NATIVE_ASSETS`:
    * `stables`: address-verified stablecoins (constant USD=1).
    * `requiredAssets`: canonical price assets (e.g. ETH, SOL, POL, ...) used by
      legs with `legs`, `trades`, min/max timestamp; if price db provided, verify
      with `prices.priceAt(asset, ts)` for each leg timestamp (covered/missing counts,
      `covered = missingLegs === 0`), plus `priceSource` "price_db"; if no price db,
      `covered: null`.
    * `swap_implied`: unpriced legs on swaps whose opposing side has a stable or
      covered canonical leg; count legs/tokens; `unpricedLegs` / `unpricedTokens`
      top list with token, symbol, legs count, sample txHash.
  - `allRequiredPricesCovered`: true/false/null.
- Outputs: if `--out` given write `data-requirements.json` and
  `data-requirements.md` (human-readable summary + missing fetch list/commands);
  always print one summary JSON line to stdout:
  `{command:"requirements", network, wallets, traderCandidates, airdropNoise, requiredAssets, coveredAssets, missingAssets, swapImpliedLegs, unpricedLegs, out?}`.
- CLI `--out` optional (if omitted do not write files). `--price-db` optional
  (falls back to `RECON_PRICE_DB`); missing/unreadable explicit price-db path is a
  clear CliError.
- Add usage text; keep existing commands/tests green.

Standard workflow (to be documented):
`discover -> history -> requirements (screen + price requirements/coverage) ->
backfill missing anchors via iflow/database script -> enrich -> verify/logs -> ledger`.
No external micro-cap OHLCV lookup: token USD comes from anchor/stable swap leg or
stays unpriced.

## D30 — Ownership (Wave 1, worktrees, disjoint)

- sw-a `fix-enrich-log`: `src/recon/enrich.ts`, `src/recon/log.ts`,
  `test/recon-enrich.test.ts`, `test/recon-log.test.ts`,
  `test/recon-enrich-cli.test.ts`. No other files.
- sw-b `fix-solana-meta`: `src/sources/solana.ts`, `test/solana.test.ts`.
- sw-c `feat-requirements`: `src/recon/requirements.ts` (new),
  `tools/recon.ts`, `test/recon-requirements.test.ts` (new),
  `test/recon-requirements-cli.test.ts` (new). No other files.
Workers copy main `node_modules` into worktree if absent; unset
`ETHERSCAN_API_KEY` for tests; run `bun x tsc --noEmit` and their test files.
Wave 2 (after merges): data leaf reruns enrich `--force` on 8 chains + requirements,
updates data/recon artifacts/reports. Captain owns docs/audit/report and decisions.
