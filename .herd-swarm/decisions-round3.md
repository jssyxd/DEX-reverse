# Round 3 — recon logs to detailed trade records + OKX/Binance history backfill

Date: 2026-12-16 UTC. Captain decisions. This file is read-only for workers.

## Problem statement (verified on current data/recon DBs)

- `data/recon/<net>/recon.db` holds 23582 (eth), 39728 (bsc), 64362 (base), 23055 (arbitrum),
  20113 (polygon_pos), 17331 (optimism), 20065 (avax), 625 (solana) trade tx rows, but:
  - `volume_usd` = 0 non-null on every chain; `fee_usd` = 0 non-null; `side` = 0 non-null.
  - Token-leg trades: eth 3582 (paired 1), bsc 19863 (paired 1), base 4452 (paired 4),
    arbitrum 4101 (paired 0), polygon_pos 6992 (paired 2788), optimism 4403 (paired 1043),
    avax 112 (paired 2), solana 607 (paired 497).
  - Most EVM "partial" rows are single ERC-20 legs: native ETH/BNB/POL/AVAX payment or
    proceeds are invisible to tokentx, and many in-only rows are airdrops/claims from
    contract-initiated transfers (tx from != wallet, tx.value=0).
- Lake `/home/da/桌面/iflow/database` already has partial Binance Vision 1m zips (only
  BTCUSDT/ETHUSDT 2023-01..2026-11), OKX 15m only for a 2026-09-30..10-15 window
  (4 symbols), and governed `futures_um` parquets with gaps/timeframes covering only
  Jan 2024 for many symbols. There is no 2-year 2024-12..2026-12 OKX history and no
  compact USD price lookup for recon timestamps.

## D19 — Goal and truth rules

Convert each wallet's recon action log into detailed trade records without deleting
stored facts. Enrich existing rows (fill only null/derived fields) and re-render logs.
Never fabricate USD or side: unknown stays null. Every derived value must come from
(a) a price bar in the governed price DB, (b) a stablecoin constant (USD = 1), or
(c) the opposing leg of a same-tx swap with a known USD value.

## D20 — Native side of EVM swaps

EVM native movement is recovered from two sources and merged per tx/direction:
1. Direct tx value (`tx.value`) from a batched public RPC `eth_getTransactionByHash`
   (`PUBLIC_RPC_URLS` in `src/chains.ts`), attached only when `from` or `to` is the wallet.
2. Internal transactions (`txlistinternal` / MCP `get_internal_transactions` /
   Blockscout `/api/v2/addresses/{addr}/internal-transactions?filter=from|to` /
   Routescan `txlistinternal`). Failed calls (`isError`/`errCode`/`success=false`/`error`)
   are skipped. A tx whose in and out native sums cancel is skipped.

Native leg shape: existing `trade_legs` row with `token = ""` (null token), symbol = chain
native symbol (ETH/BNB/POL/AVAX/SOL), decimals = 18 (9 for SOL), direction in/out,
amountBaseUnits = summed wei/lamports, usdValue derived later. Only attached to txs that
already have at least one token leg (this preserves the log's value-moving scope).
Solana native lamport deltas are not backfilled in this round (documented limitation).

## D21 — Price DB contract (produced by data-lake-backfill)

Governed location: `/home/da/桌面/iflow/database/03_governed_lake/recon_prices/price_bars.sqlite`
SQLite table:

```sql
CREATE TABLE prices (
  asset TEXT NOT NULL,   -- canonical USD asset: ETH, BTC, BNB, SOL, AVAX, POL, ARB, OP, LINK, UNI, AAVE
  ts INTEGER NOT NULL,   -- unix seconds (bar open time)
  close REAL NOT NULL,
  source TEXT NOT NULL,  -- binance_vision | binance_api | okx_history
  PRIMARY KEY (asset, ts, source)
);
CREATE INDEX prices_by_asset_ts ON prices (asset, ts);
```

- Binance Vision 1m spot klines (2024-12-01..2026-12-16) are the primary 1m source;
  current incomplete month comes from Binance public klines API.
- OKX public `/api/v5/market/history-candles` (limit=300 verified) supplies 1H and 15m
  for 10 USDT spot instruments [BTC,ETH,BNB,SOL,AVAX,POL,ARB,OP,LINK,UNI], window
  2024-12-01..2026-12-16, raw + governed parquet under the lake.
- `PriceLookup.priceAt(asset, tsSec)` returns the latest bar with ts <= tsSec and
  ts >= tsSec - maxAgeSec (default 1800s). Missing coverage => null, never interpolate.

Token→asset mapping (symbol uppercase, strip spaces; addresses checked per chain):
- ETH/WETH (eth, arbitrum, base, optimism) -> ETH; BTC/WBTC/cbBTC/BTC.b -> BTC;
  BNB/WBNB -> BNB; POL/WPOL/MATIC/WMATIC -> POL; AVAX/WAVAX -> AVAX; SOL/WSOL -> SOL;
  ARB -> ARB; OP -> OP; LINK -> LINK; UNI -> UNI; AAVE -> AAVE.
- Stables (USD=1): USDC, USDC.E, USDT, USDТ? (normalize Unicode), USDT0, USD₮0,
  DAI, BUSD, FDUSD, TUSD, FRAX, USDe, USDbC. Matching by normalized symbol; wrapped
  native tokens also accepted by symbol.
- For other long-tail tokens there is no historical price series in this round; their
  USD comes only from swap pairing (opposing leg), else null.

## D22 — Enrichment semantics

- `action`: `swap` (both in and out legs) | `transfer_in` | `transfer_out` | `unknown`.
- `pairing`: existing store rule (derived from legs).
- `side` (only for swaps): quote = stable or native/wrapped major from mapping above.
  If any in-leg is quote and any out-leg is non-quote => `buy`; if any out-leg is quote
  and any in-leg is non-quote => `sell`; otherwise null.
- Leg USD: keep source-provided USD; stable symbol => amount * 1; mapped asset =>
  amount * priceAt(asset, ts). Swap propagation: if one side total USD is known and the
  other side has exactly one unpriced leg, that leg's USD = known side total.
- `volume_usd`: if out-side all priced => sum(out); else if in-side all priced => sum(in);
  else null. Never partially sum.
- `fee_usd`: existing feeUsd if present; else feeNative / 10^nativeDecimals * native
  priceAt(ts) when covered; else null.
- `method`: raw selector `0x` + 8 hex may be decoded via openchain.xyz batch lookup when
  `--decode-methods` is passed; cache in `.cache/4byte.json`; network failure keeps the
  selector and never fails the run. Decoded label is recorded in trade-records JSONL and
  written back to `trades.method` via new Store method `setTradeMethod`.
- Persist via existing `upsertTrade` (COALESCE fills nulls) and `upsertLeg`; add native
  legs before pricing; rerunning is idempotent.

## D23 — Enrichment output artifacts

- `data/recon/<net>/trade-records.jsonl`: one JSON line per enriched trade, keys:
  network, wallet, txHash, blockNumber, blockTimestamp, isoTime, action, side, pairing,
  method, methodLabel, volumeUsd, feeNative, feeUsd, legs[{direction,token,symbol,
  decimals,amountBaseUnits,amountHuman,usdValue}], source.
- Existing `tools/recon.ts log` re-renders wallet logs from the enriched DB (format
  unchanged); `enrich` command also writes `<out>/trade-records.jsonl` and
  `<out>/enrichment.jsonl` (one canonical row per wallet with counts/sources/errors).
- Resume: cursor scope `recon-enrich:<network>:<wallet>` stores JSON `{complete:true,...}`;
  reruns skip complete wallets unless `--force`. Errors keep `complete:false` and stay
  resumable; failed provider is never recorded as empty success.

## D24 — Ownership & leaves (Wave A, disjoint)

- Captain owns: `.herd-swarm/**`, `.field-guide/**`, `.herd-dispatch/**`, final integration.
- impl-enrich-core: `src/recon/enrich.ts`, `src/store/store.ts` (additive only),
  `test/recon-enrich.test.ts`. Worktree.
- impl-native-sources: `src/sources/native-history.ts` (new), `test/native-history.test.ts`.
  Worktree. Does not edit existing files.
- data-lake-backfill: runs in `/home/da/桌面/iflow/database` (separate data repo).
  Owns new files: `scripts/fetch_recon_market_history.py`,
  `01_raw_lake/binance_vision/**` additions, `01_raw_lake/binance_api/**`,
  `01_raw_lake/okx/history/**`, `03_governed_lake/recon_prices/**`. Does not modify or
  commit existing database files or git state. Data-acquisition leaf without worktree
  (writes ignored data into the real lake dir; disjoint paths).
- r-enrich-research / r-data-research: read-only research leaves, no worktree, answer in
  `.herd-dispatch/jobs/<name>/result.md`.
- Wave B (after E1+E2a+E3 merge): impl-enrich-cli owns `tools/recon.ts`,
  `test/recon-enrich-cli.test.ts`; then a data worker runs enrichment over all 8 chains
  writing `data/recon/<net>/` only.

## D25 — Verification

After each merge: `bun test` (new + existing recon/store/solana tests) and
`bun x tsc --noEmit` in the repo. Data leaf: run script, verify sqlite query at a recon
timestamp, OHLC invariants, row counts/date ranges, file paths. Real data run: before/after
coverage stats per chain, priced trades > 0, paired swaps > 0, sample swap cross-checked
by hand, idempotent rerun, logs contain populated side/usd/fee.

## Round 3 review amendments (2026-12-16, after independent review)

- **D21 amended**: token→asset/stable mapping is by contract address / Solana mint
  allowlists (`TOKEN_ASSETS`, `STABLE_TOKENS`), never by symbol; spoofed symbols in real
  recon data are long-tail (unpriced unless swap-propagated). Native is `token === null`
  (stored `""`). `decimals <= 0` legs are never priced; swaps containing one get
  `side=null`.
- **D22 amended**: `action` union includes `"wrap_unwrap"` (native↔wrapped native with
  the same underlying asset; `side=null`, computed `volumeUsd=null`). Existing source
  `side` is preserved (`trade.side ?? derivedSide`). If both buy and sell quote/non-quote
  conditions hold (ambiguous multi-leg tx), `side=null`. Derived native legs are merged
  and updated on retry (Store.replaceNativeLeg / setTradeVolume) so incomplete→complete
  reruns correct amounts. Store no longer has a leg-derived volume fallback
  (`listTrades` returns stored `volume_usd` only).
- **D23 amended**: CLI `enrich` requires `--price-db` or `RECON_PRICE_DB`; cursor JSON
  includes `noNative`; skipped complete rows carry prior `sources`/`errors`; wallet
  `complete` is `internalComplete` (independent of fallback warnings/RPC limitations).
- **D20 amended**: RPC `eth_getTransactionByHash` `tx.value` candidates are verified by
  a batched `eth_getTransactionReceipt` (`status === "0x1"`) before attaching native
  value; reverted/unavailable receipts drop the value transfer with a warning. Blockscout
  requests set `include_zero_value=false`; Blockscout/Routescan have shared pacing slots.
- **Price data**: data-lake backfill adds AAVE as an 11th canonical asset (Binance
  AAVEUSDT 1m + OKX AAVE-USDT 1H/15m), normalizes Vision ms/µs timestamps, excludes OKX
  `confirm="0"` in-progress bars, and asserts full-window coverage in verify/manifest.
- **Research docs**: `research/recon-enrichment-research.md`,
  `research/market-history-research.md`; workflow reference `docs/recon-enrichment.md`.
