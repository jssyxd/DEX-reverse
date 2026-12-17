# Audit: our recon work against the Gemini review (2026-12-17)

Scope: compare the Gemini diagnosis of three sample logs and the old Swarm report with
what our current code and `data/recon/*` actually do, then record the corrections made
in Round 4.

## Verdict at a glance

| Gemini point | Verdict on current tree | Evidence and action |
|---|---|---|
| ETH samples (`0xb36c…`, `0x58a4…`) are passive spam-airdrop receipts, not trades | **Confirmed (counts changed after our rerun)** | Current `eth`: `b36c` 396 records (396 in-only / 0 paired), `58a4` 336 records (336 in-only / 0 paired); 7 and 6 records respectively carry URL/verify-style symbols; 81 tx hashes are shared across the two wallets. Older 386/325 counts came from an earlier snapshot. |
| `method=-` / `fee=-` because airdrop sends are external txs | **Confirmed** | Passive token-transfer rows carry no tx metadata; e.g. `b36c` has 0/396 rows with method/nonce/fee. Added `passive_inbound`/`spam_airdrop` flags and wallet screening instead of calling these bot trades. |
| Airdrop cadence contaminates bot/human confidence | **Confirmed; screening added, classifier not yet filtered** | Current `ClassifyStage` still scores all value-moving rows; 55/77 value-moving wallets across the 8 chains have 0 paired leg-trades (eth 9/10, bsc 9/10, base 8/10, arbitrum 10/10, polygon 5/10, optimism 5/10, avax 8/9, solana 1/8). `requirements` now emits `airdrop_noise` vs `trader_candidate`; feeding that into `classify` is next. |
| Solana `4mkupA…` is a real operator wallet; logs lack semantics/names; direction looked reversed | **Confirmed, including a worse bug we found** | Current `4mkupA`: 36 records / 57 legs, 17 paired, 19 partial; 6 one-lamport dust legs; 5 txs in slot `481971045`. **Our `side` derivation was inverted** (buy/sell swapped); fixed in Round 4 and data force-re-enriched. `method`/`symbol` were null for all 36 records / 57 legs before the fix; Solana parser now extracts program labels and known mint symbols for future history fetches. Existing stored Solana DB was not re-fetched yet, so old records keep null symbols/methods. |
| EVM lacks native legs (`tx.value` + internal transactions) | **Already implemented in Round 3; stale** | `src/sources/native-history.ts` merges tx.value + internal txs; current DB has native legs on polygon 5, optimism 8, avax 8, solana 604; optimism has 216 sided swaps and 2,533 priced fees. The airdrop-heavy chains have no swaps to attach native legs to. |
| `source` hardcoded to `blockscout`, even for Solana | **Stale for records; valid for log header** | Current record sources are `etherscan` (EVM) and `solana`; `history.ts` default is chain-aware. `log.ts` header default still said Blockscout/public RPC for Solana — fixed in Round 4 to a neutral store description. |
| Swarm was BLOCKED needing 730d historical OHLCV for thousands of micro-cap tokens | **Stale in our current pipeline; lesson still valid** | Round 3 already pivoted to 11 anchor series (2024-12..2026-12, 12,598,192 price rows; 11 `price_series/*.f64`) and swap-leg USD propagation. Round 4 adds an explicit post-history requirements/coverage step so we never assume what data is needed. |
| Need token metadata / protocol / pool validity | **Partially addressed** | Solana instruction program IDs now map to protocol labels (Jupiter/Pump.fun/Raydium/Orca/Meteora) for fee-payer txs; known mint symbols (SOL/WSOL/USDC/USDT) are set. Arbitrary micro-cap token names and pool-liquidity checks are still not fetched (documented limitation). |
| Need dust/spam filtering and human-readable log labels | **Fixed in Round 4** | `trade-records.jsonl` now has `flags` (`dust`, `passive_inbound`, `spam_airdrop`) and per-leg `usdSource`; logs render `[买入]/[卖出]/[兑换]/[转入]/[转出]/[包装/解包]/[交易]` + `flags=` + action counts. Current logs contain 0 `[成交]` lines. |
| Need FIFO ledger, unmatched-outflow marking, period balances, bundle/session aggregation | **Still open (roadmap)** | Not implemented in Round 4. `trade-records.jsonl` is the cleaned event layer; ledger/PnL and same-slot bundle aggregation remain next-step work. |

## Critical bug found by this audit: inverted swap side

Wallet leg convention: `direction=in` means the wallet received the asset; `out` means
the wallet sent it. Round 3 derived `buy` as `inQuote && outNonQuote`, which is the
opposite of the standard wallet view and of Gemini's examples.

- Before fix, Solana tx `41pjXLSd…` (receives `AmvBgu…pump`, pays 32.83 SOL) was
  `side=sell`; tx `4vhTekhM…` (pays tokens, receives 787.05 SOL) was `side=buy`.
- Round 4 sets: quote **out** + non-quote **in** = `buy`; quote **in** + non-quote
  **out** = `sell`; both/neither = null; source-provided side still wins; wrap/unwrap
  stays null (`src/recon/enrich.ts` `deriveTradeSemantics`).
- Existing derived `trades.side` values were cleared before `--force` re-enrichment.
  Result: optimism flipped 9 buy / 207 sell → 207 buy / 9 sell; Solana flipped
  260 buy / 221 sell → 221 buy / 260 sell; sample `41pj…` is now `buy`, `4vh…` is
  `sell`; polygon remained side-null because its swaps are stable↔WPOL (both quote),
  a documented quote-tier limitation rather than an inversion.

## Round 4 changes and evidence

- **Code**
  - `src/recon/enrich.ts`: corrected side semantics in exported `deriveTradeSemantics`;
    added `usdSource` on legs and `flags` on records; all rules shared by enrichment
    and logs.
  - `src/recon/log.ts`: human-readable action labels, flags, action summary stats,
    neutral default source header; removed generic `[成交]`.
  - `src/sources/solana.ts`: program-id extraction (top-level + inner instructions),
    known DEX/program labels, fee-payer `method`, known mint/native symbols.
  - `src/recon/requirements.ts` + `tools/recon.ts requirements`: per-wallet eligibility
    screening and per-chain price/data requirements + coverage audit; writes
    `data-requirements.json` and `data-requirements.md`. Solana screening falls back
    to paired-swap evidence when pre-D28 method metadata is absent (`solana`: 7
    trader_candidate / 1 airdrop_noise / 2 low_activity; optimism 2, polygon 3,
    other EVM chains 0 due to airdrop sample).
- **Data** (`data/recon/*`, backup `data/recon-pre-audit-20261217/`)
  - All 8 chains force-enriched locally with `--no-native --force --decode-methods`:
    0 errors, 10/10 wallets complete, existing native legs preserved (verified as
    multiset-equal to backup).
  - Requirements on all 8 chains: all required anchor assets covered, `missingAssets: []`;
    `allRequiredPricesCovered: true`. Required assets actually used:
    `ETH`, `ARB`, `BTC`, `POL`, `OP`, `AVAX`, `SOL`; no micro-cap OHLCV needed.
  - Flags after fix: Solana 10 dust records (including 6 one-lamport legs in
    `4mkupA`), eth `b36c` 7 spam-airdrop records, `58a4` 6; optimism 1,032
    passive-inbound, 673 spam-airdrop; all chains in per-chain `report.md`.
  - Idempotence: polygon rerun without `--force` returned 0 updates and identical
    `trade-records.jsonl` sha256
    (`bec284c8…cd36d9abad65`).
- **Checks**: `bun x tsc --noEmit` clean; `env -u ETHERSCAN_API_KEY bun test`
  **193 pass / 0 fail** (21 files); logs grep `[成交]` = 0; requirements refreshed all
  8 chains after the Solana screening fallback (missingAssets empty everywhere).

## Gaps closed in rounds 5–7 (2026-12-17)

1. **`ClassifyStage` airdrop filtering** — `classify` now accepts `--exclude-non-trading`
   (`excludeNonTrading: true`), removing dust and passive-inbound rows through the shared
   `isClearlyNonTradingTrade` predicate; `requirements` screening remains the
   pre-enrichment eligibility audit. Default behavior is unchanged for callers that do not
   opt in.
2. **Solana token metadata and liquidity** — `tools/recon.ts solana-metadata` caches
   Jupiter tokens-v2 metadata (symbol/name/decimals/isVerified/liquidity/pool) with
   429/5xx retry/backoff; `history --network solana --solana-metadata <cache>` resolves
   unknown mint symbols. `tokenHasLiquidity`/`isLikelySpamToken` expose pool-liquidity
   checks, and the CLI reports `spamCandidates` without dropping on-chain facts.
3. **Solana program labels** — fee-payer transactions record Jupiter/Pump.fun/Raydium/
   Orca/Meteora or the first non-infra program id; new history runs populate symbols and
   methods. Existing pre-D28 rows keep `method=null` until a fresh history fetch; the
   audit data run backfills symbols for known mints and tests the new path.
4. **FIFO ledger** — `src/recon/ledger.ts` + `tools/recon.ts ledger` implement FIFO lots,
   closed/open episodes, realized PnL, unmatched outflows, same-block session summaries,
   and `--as-of` period balances; `docs/recon-ledger.md` documents the rules. Human logs
   remain flat per-tx and bundle/session aggregation lives in ledger JSON.
5. **Quote tiers** — side derivation now ranks stable (0) > wrapped/native (1) > other
   canonical major (2), so stable↔WPOL and WETH↔WBTC resolve to buy/sell instead of
   `null`; equal-tier pairs stay `null`.
6. **Receipt evidence and sourcing join** — persisted `swap_evidence` can fill still-null
   leg USD conservatively (`--receipt-evidence`), and `leaderboard --ledger` joins
   verified on-chain PnL/win-rate onto candidates.

Still open: stored pre-Round-4 leg USD is labelled `usdSource: "provided"`; Solana
liquidity flags are not persisted on legs; logs do not annotate same-block bundles
inline; full history re-fetch of the old Solana DB to populate program labels was not
run in this pass.

Round 7 verification (2026-12-17): `bun x tsc --noEmit` clean; `env -u ETHERSCAN_API_KEY
bun test` **351 pass / 0 fail** (31 files); 8-chain price requirements `missingAssets: []`
after refreshing Binance current-month bars to 2026-12-17T16:00Z; Solana metadata cache
10/10 mints; quote-tier re-enrichment produced 3,698 buy / 3,990 sell on Polygon.

## Standard data-augmentation workflow (now part of our pipeline)

```
discover -> history -> requirements (screen + price/data plan)
         -> backfill only missing anchor series -> enrich -> verify -> (ledger/PnL)
```

1. **Fetch on-chain behavior** (`discover`, `history`) and keep raw facts.
2. **Audit needs before enrichment** (`requirements --price-db … --out …`):
   - classify wallets (`trader_candidate` / `airdrop_noise` / `low_activity`) so
     airdrop-only wallets do not consume deep-history budget or bot features;
   - list canonical anchor/stable assets actually touched by trades and verify every
     trade timestamp is covered by the governed price lookup;
   - separate swap-implied legs (micro-cap token priced from the opposing anchor leg)
     from genuinely unpriced long-tail tokens; never request 730d OHLCV for micro-caps.
   - Note: run on a raw/pre-enrich DB for planning; after enrichment, stored USD values
     count as `provided` in coverage but the required canonical assets and coverage
     remain verifiable.
3. **Backfill only what is missing**: add missing anchor symbols to
   `/home/da/桌面/iflow/database/scripts/fetch_recon_market_history.py`, run it
   (Binance Vision 1m + current API + OKX 1H/15m), verify manifest + binary series.
   Stablecoins use USD=1; do not chase micro-cap OHLCV.
4. **Enrich** (`enrich --price-db … --decode-methods`): native legs, side, volume,
   fee, USD provenance, dust/spam flags, decoded methods, trade records and logs.
   For a corrected rule on existing data, clear derived `trades.side` before
   `--force` (source-provided side is preserved otherwise).
5. **Verify and report**: `requirements` coverage (all required anchors covered),
   optional `--force` rerun/idempotence, sample cross-check of swaps/fees, scan logs
   for action labels and flags; append per-chain `report.md`.
6. **Downstream (next)**: FIFO ledger, realized/unrealized PnL, unmatched-outflow
   flags, bundle/session aggregation.
