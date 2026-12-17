# Recon enrichment: action logs → detailed trade records

The recon pipeline stores raw on-chain facts per wallet (`trades` + `trade_legs`). The
`enrich` command fills derived detail onto those facts and writes a structured record
per trade. Nothing fetched by `history` is deleted; the command is idempotent and
resumable per wallet.

## Command

```bash
export ETHERSCAN_API_KEY=...          # optional; enables Etherscan V2 first in the ladder
bun run tools/recon.ts enrich \
  --network <net> \
  --addresses-file data/recon/<net>/addresses/tier-10.txt \
  --db data/recon/<net>/recon.db \
  --out data/recon/<net> \
  --price-db /home/da/桌面/iflow/database/03_governed_lake/recon_prices/price_bars.sqlite \
  --decode-methods
```

Flags: `--since-days` (default 730), `--limit`, `--offset`, `--force`,
`--no-native` (skip provider fetches; already-persisted legs still used),
`--decode-methods` (openchain.xyz selector lookup, cached in `.cache/4byte.json`),
`--method-cache <path>`, `--receipt-evidence` (opt-in fallback that fills still-null
leg USD values from persisted same-tx `swap_evidence` records; never overwrites an
existing USD value, and records a reason when evidence is ambiguous/mismatched).
`RECON_PRICE_DB` is the fallback when `--price-db` is absent.

Outputs in `--out`:
- `trade-records.jsonl` — one JSON line per enriched trade (schema below).
- `enrichment.jsonl` — one canonical row per wallet with counts, sources, errors,
  `complete`, `skipped`, `at`.
- `logs/<net>__<wallet>.log`, `logs/<net>__summary.log` — re-rendered from the enriched
  store using the existing log format (side/USD/fee fields now populated where known).
- `recon.db` — filled rows (only null/derived fields are written).

Resume cursor: `recon-enrich:<network>:<wallet>` stores the wallet summary JSON. Complete
wallets are skipped unless `--force`; failed providers leave `complete:false` so a rerun
retries. Output `trade-records.jsonl` still includes skipped wallets (derived in-memory
from the enriched store), so reruns are byte-identical. The cursor also records the
`receiptEvidence` flag so enabling it performs one reprocessing pass on previously
complete wallets.

## Record schema

```json
{
  "network": "polygon_pos",
  "wallet": "0x...",
  "txHash": "0x...",
  "blockNumber": 123,
  "blockTimestamp": 1797000000,
  "isoTime": "2026-12-11T...",
  "action": "swap | transfer_in | transfer_out | wrap_unwrap | unknown",
  "side": "buy | sell | null",
  "pairing": "paired | partial | unknown",
  "method": "0x... or name or null",
  "methodLabel": "decoded signature or name or null",
  "volumeUsd": 123.45,
  "feeNative": "207411930100256",
  "feeUsd": 0.31,
  "flags": ["dust", "passive_inbound", "spam_airdrop"],
  "legs": [
    {
      "direction": "in | out",
      "token": "0x... or null (native)",
      "symbol": "USDC",
      "decimals": 6,
      "amountBaseUnits": "1000000",
      "amountHuman": "1",
      "usdValue": 1,
      "usdSource": "provided | stable | series | swap_implied | receipt_evidence | null"
    }
  ],
  "source": "etherscan",
  "receiptEvidence": {
    "status": "filled | not_filled",
    "filledLegs": 1,
    "reason": "token_mismatch | amount_mismatch | evidence_ambiguous | null"
  }
}
```

`feeNative` is a decimal string in `trade-records.jsonl` (bigint serialized by replacer);
`null` when unknown. `receiptEvidence` is present only when `--receipt-evidence` found
persisted same-tx receipt evidence for the trade.

## Data requirements / screening (run after history, before enrichment)

```bash
bun run tools/recon.ts requirements --network <net> \
  --addresses-file data/recon/<net>/addresses/tier-10.txt \
  --db data/recon/<net>/recon.db --out data/recon/<net> \
  --price-db data/prices/price_bars.sqlite
```

Outputs `data-requirements.json` + `data-requirements.md` and a one-line JSON summary:
- wallet screening (`trader_candidate` / `airdrop_noise` / `low_activity`, paired ratio,
  active tx count, suspicious airdrop symbols) so passive airdrop wallets are not
  mistaken for traders;
- required canonical price assets touched by legs, per-asset coverage at each leg
  timestamp against the price lookup (`coveredLegs`/`missingLegs`);
- `swapImpliedLegs` (long-tail leg opposite a stable/anchor leg) vs `unpricedLegs`
  and top unpriced tokens.

The standard data-augmentation workflow (fetch on-chain -> requirements/screen ->
backfill only missing anchor series -> enrich -> verify -> ledger) and the full
Gemini-review audit are in [docs/audit-gemini-20261217.md](audit-gemini-20261217.md).
Use the local fast price copy (`data/prices/price_bars.sqlite` + `price_series/*.f64`)
for runtime; the CIFS lake copy is canonical but slow.

## Semantics (frozen in `.herd-swarm/decisions-round3.md` D19–D23; side corrected in round 4)

**Native legs (EVM).** `src/sources/native-history.ts` recovers native coin movement for
txs that already have at least one token leg:
1. Internal transactions via provider ladder: Etherscan V2 (`txlistinternal`, keyed;
   free plan serves eth/arbitrum/polygon_pos) → keyless Etherscan MCP
   (`get_internal_transactions`, all 7 chains, hourly cap detected) → Blockscout v2
   (`/api/v2/addresses/{addr}/internal-transactions?filter=to|from&include_zero_value=false`)
   → Routescan (`txlistinternal`).
2. Direct `tx.value` via batched public JSON-RPC `eth_getTransactionByHash`
   (`PUBLIC_RPC_URLS`, batch 20, paced by `NATIVE_RPC_MIN_INTERVAL_MS`, default 250ms).

Failed frames (`isError`/`errCode`/`success:false`/non-empty `error`) are skipped. In/out
native sums are aggregated per tx and direction; equal in==out cancels. Native leg shape:
`token=null`, symbol/decimals from the chain (`ETH` 18, `BNB` 18, `POL` 18, `AVAX` 18,
`SOL` 9). Solana native deltas are already present in the stored Solana legs (`token=""`,
decimals 9) from the history adapter; `NativeHistory` is EVM-only.

**Token identity is by contract address/mint, never by symbol.** The allowlists
`TOKEN_ASSETS` and `STABLE_TOKENS` in `src/recon/enrich.ts` map real chain addresses to
canonical price assets (`ETH, BTC, BNB, POL, AVAX, SOL, ARB, OP, LINK, UNI, AAVE`) and
stablecoins. Real recon data contains spoofed symbols (fake `ETH`/`BNB`/`AVAX`/`cbBTC`
contracts, zero-width lookalikes); they are treated as unknown long-tail tokens. Solana
token legs use built-in symbols for WSOL/USDC/USDT and otherwise resolve from the
Jupiter metadata cache (`tools/recon.ts solana-metadata`); unmapped mints stay `null`.

**Decimals guard.** `decimals == 0` means unknown, not 1. Such legs are never priced; a
swap containing any `decimals <= 0` leg gets `side=null`.

**Action / pairing / side / volume.**
- `pairing` derives from leg directions: both = `paired`, one = `partial`, none = `unknown`.
- `wrap_unwrap`: both directions exist and all legs share the same non-stable underlying
  asset category (native ↔ wrapped native). `side=null`, swap volume excluded.
- `action=swap` otherwise when both directions exist; transfer_in/out for one side.
- `side` only for swaps: quote legs are tiered as stable (0, address allowlist) >
  wrapped/native major (1: native sentinel or chain wrapped-native address such as
  WETH/WBNB/WPOL/WAVAX/WSOL) > other canonical major (2: e.g. WBTC/cbBTC/BTC.b or bridged
  ETH on Polygon). The side with the stronger quote tier is the quote side; the other
  side is the base. quote **out** + base **in** = `buy`; quote **in** + base **out** =
  `sell`; equal tiers (stable↔stable, wrapped↔wrapped), no quote tier, wrap/unwrap and
  non-swaps stay `null`.
- Leg USD: source-provided USD kept; address-verified stable = human amount (USD=1);
  mapped asset = human amount × `priceAt(asset, ts)` within `maxPriceAgeSec` (1800s);
  otherwise null. For a swap where one side is fully priced and the other has exactly one
  unpriced leg, the unpriced leg inherits the known side total.
- `volume_usd`: out-side sum when every out leg is priced; else in-side sum when every in
  leg is priced; else null (all-or-none). `Store.listTrades` uses the same all-or-none
  fallback, never a partial sum.
- `fee_usd`: source value if present; else `feeNative / 10^nativeDecimals ×
  priceAt(nativeAsset, ts)`.
- Method decoding: only `0x`+8 hex selectors; openchain.xyz batch lookup (`filter=true`,
  chunks of 50), cached; first non-filtered candidate preferred; network failure keeps
  the selector and never fails the run. Labels are written to `trades.method` and
  `methodLabel` in the record.

## Price database

Produced by `/home/da/桌面/iflow/database/scripts/fetch_recon_market_history.py` into the
dataBaseLake:

- Raw: `01_raw_lake/binance_vision/klines_1m/{SYM}/{SYM}-1m-{YYYY-MM}.zip` (2024-12..2026-11),
  `01_raw_lake/binance_api/klines_1m/{SYM}/2026-12.json` (current month),
  `01_raw_lake/okx/history/{INST}/{BAR}/{INST}_{BAR}_raw.jsonl` (1H + 15m).
- Governed: `03_governed_lake/recon_prices/binance_spot/...`,
  `03_governed_lake/recon_prices/okx_spot/...`, `manifest.json`, and
  `price_bars.sqlite`:

```sql
CREATE TABLE prices (
  asset TEXT NOT NULL,      -- BTC, ETH, BNB, SOL, AVAX, ARB, OP, POL, LINK, UNI, AAVE
  ts INTEGER NOT NULL,      -- unix seconds (bar open time)
  close REAL NOT NULL,
  source TEXT NOT NULL,     -- binance_vision | binance_api | okx_history
  PRIMARY KEY (asset, ts, source)
);
```

`openPriceDb(path, {maxAgeSec})` fails clearly when the file/table is missing and queries
the latest bar with `ts <= tradeTs` and `ts >= tradeTs - maxAgeSec`.

## Solana token metadata and liquidity

`tools/recon.ts solana-metadata --mints-file <path|--mints a,b> --out <cache.json>`
fetches Jupiter tokens-v2 metadata (`https://lite-api.jup.ag/tokens/v2/search?query=<mint>`)
into a cache file (`mint -> symbol/name/decimals/isVerified/liquidityUsd/firstPoolId/tags`).
Fetching reuses existing cache entries, retries HTTP 429/5xx/network/invalid-JSON with
exponential backoff (honoring numeric `Retry-After`, default concurrency 2, 3 retries),
and records per-mint failures without stopping the batch.

`history --network solana --solana-metadata <cache.json>` resolves unknown mint symbols
from the cache (built-in WSOL/USDC/USDT symbols win) and records fee-payer program labels
(Jupiter/Pump.fun/Raydium/Orca/Meteora or the first non-infra program id). The module also
exports `tokenHasLiquidity` (needs `firstPoolId` and positive `liquidityUsd`) and
`isLikelySpamToken` (cached metadata with neither liquidity nor verification); the CLI
reports `spamCandidates` but never drops on-chain facts.

## Known limitations

- Long-tail tokens (other than allowlisted majors/stables) have no historical price
  series in this round; USD is derived only from swap pairing, else null.
- Same-tx duplicate token transfers of the same token/direction collapse under the
  existing `trade_legs` primary key; they are not summed.
- Multi-swap/multicall txs have one record per wallet+tx; side/volume may be ambiguous.
- Failed outer transactions are not explicitly receipt-checked; successful token
  transfers/logs only come from executed txs, and failed internal frames are skipped.
- Native-only transactions (no token leg) are outside recon log scope.
- L2 `fee_native` may or may not include L1 data fee depending on the provider.
- Solana symbols come from built-in mints or the Jupiter metadata cache; mints without
  cache metadata stay `symbol=null`. Program/protocol labels are recorded only on new
  history fetches (existing pre-D28 rows keep `method=null` until re-fetched). Liquidity
  flags are reported by `solana-metadata`; they are not persisted on legs.
- `flags` are deterministic heuristics: `dust` = all legs human amount <= 1e-6;
  `passive_inbound` = inbound transfer with no method (and no fee on EVM);
  `spam_airdrop` = passive inbound whose symbol matches URL/verify/claim/airdrop patterns.
- `usdSource` records how a leg was valued when first derived; values already stored
  before a pass are labelled `provided`.
- `ClassifyStage` keeps its historical behavior by default; pass `--exclude-non-trading`
  (or `excludeNonTrading: true`) to remove dust/passive-inbound airdrop rows before
  computing features. `requirements` screening remains the pre-enrichment eligibility
  audit.
- FIFO/weighted-cost PnL, unmatched-outflow marking, open-inventory mark-to-market,
  same-block session summaries and period balances live in `src/recon/ledger.ts` and
  `docs/recon-ledger.md`. Human logs remain flat per-tx; bundle/session aggregation is
  consumed from ledger JSON.
- Provider errors (e.g. keyless Etherscan MCP hourly cap, public RPC archive refusal on
  Base) leave `complete:false` and partial native data until a successful rerun.

## Research

Open-source and community research used to freeze these rules is in
`research/recon-enrichment-research.md` (evm-indexer leg verification, rotki spam
heuristics, eth_defi fee-on-transfer, Indexbase internal-tx semantics, Triport Solana
balance deltas, Dune/DefiLlama volume conventions, Arkham/GoldRush x.com threads).

## Performance path on this machine (2026-12-17)

`/home/da/桌面/iflow` is a CIFS share (`//192.168.1.6/iflow`) with high per-page
latency; a point query against the 1.17GB `price_bars.sqlite` took ~70–95ms. The lake
script therefore also writes compact raw binary series:

- `<price_db_dir>/price_series/<ASSET>.f64` — little-endian float64 pairs
  `[unix_seconds, close, ...]` ascending (11 assets, ~17.2MB each, 188,972,944 bytes
  total). `openPriceDb` lazy-loads the needed asset file once (binary search in memory)
  and falls back to SQLite only when a series file is absent.
- A fast local copy for enrichment runs lives at `data/prices/price_bars.sqlite`
  (schema-only) + `data/prices/price_series/*.f64` (hashes verified identical to lake).
- `enrich` asks the public RPC for `tx.value` only for leg-bearing trades with stored tx
  metadata (wallet could be tx.from/to); contract-initiated token flows are excluded from
  RPC hints while internal-tx providers still cover contract-paid native. RPC batches
  default to 100 (`NATIVE_RPC_BATCH_SIZE` env override, 1..500) and abort a wallet's
  remaining batches after an all-unusable batch of ≥20.

## Results (2026-12-17, tier-10 snapshot after quote tiers + price refresh)

| chain | records | swaps | volumeUsd | feeUsd | side buy/sell | legs USD | notes |
|---|---:|---:|---:|---:|---:|---:|---|
| eth | 3575 | 1 | 3 | 0 | 0/0 | 12 | mostly inbound tokens/airdrops; 9/10 wallets zero paired |
| bsc | 19863 | 1 | 0 | 0 | 0/0 | 0 | spam tokens unpriced (allowlist blocks fake symbols) |
| base | 4452 | 4 | 2 | 0 | 0/0 | 14 | mostly inbound airdrops |
| arbitrum | 35528 | 0 | 34749 | 1037 | 0/0 | 34749 | cbBTC out-transfers priced via BTC series |
| polygon_pos | 12686 | 8479 | 10379 | 3340 | 3698/3990 | 18865 | stable↔WPOL resolves via quote tiers (3,698 buy / 3,990 sell) |
| optimism | 5219 | 1050 | 2993 | 2533 | 28/9 | 5099 | OP/ETH swaps; sides reflect tier rule |
| avax | 179 | 4 | 83 | 93 | 1/1 | 103 | includes wrap/unwrap excluded from swap volume |
| solana | 607 | 497 | 603 | 607 | 221/276 | 1098 | symbols from Jupiter cache; sides use quote tiers |

All wallets with value-moving history are `complete:true` (10/10 per chain in the
enrichment rows; 77 value-moving wallets across the 8 DBs); backup before the first
enrichment is `data/recon-pre-enrich-20261216/`, and backup before the Round 4 audit
re-enrich is `data/recon-pre-audit-20261217/`; old round1 data remains in
`data/recon-round1-20261216/`. Per-chain artifacts: `trade-records.jsonl`,
`enrichment.jsonl`, re-rendered `logs/`, appended `report.md`. Idempotent rerun on
polygon_pos produced 0 updates and identical `trade-records.jsonl` sha256.

Lake backfill deliverables (`/home/da/桌面/iflow/database`):
- `scripts/fetch_recon_market_history.py` (idempotent fetch/build/verify/series).
- Raw: Binance Vision 1m monthly zips + current-month API JSON for 11 symbols;
  `01_raw_lake/okx/history/{INST}/{1H,15m}/..._raw.jsonl`.
- Governed: `03_governed_lake/recon_prices/binance_spot/*/1m.parquet` (11 assets,
  2024-12-01..2026-12-17, 1,075,201 rows each), `okx_spot/*/{1H,15m}.parquet`,
  `price_bars.sqlite` (12,614,594 rows; binance_vision 11,563,200, binance_api 264,011,
  okx_history 787,383 = 15m rows; 1H rows collide with 15m at hourly ts under the frozen
  PK so 15m wins, documented in manifest), `price_series/*.f64` (11,827,211 rows,
  189,235,376 bytes), `manifest.json` (invariants/coverage/price-series all passed).
  The refresh extended current-month Binance API data to 2026-12-17T16:00Z and fixed the
  earlier AVAX coverage gap (`missingAssets: []` on all 8 chains afterwards).

## Receipt / log-first V0 (2026-12-17)

Enrichment already fills trade records from stored legs, native movements and the
governed price DB. The next gap found by the research leaves is raw receipt evidence:
aggregator/multi-hop transactions can hide legs from explorer token-transfer lists, and
same-tx swap execution gives a price for a token with no historical series.

`tools/receipt.ts` is the V0 decoder for one EVM transaction:

```bash
bun run tools/receipt.ts --network polygon_pos --tx 0x... \
  --wallet 0x... \
  --decimals 0x3c499c542cef5e3811e1192ce70d8cc03d5c3359=6,0x0d500b1d8e8ef31e21c99d1db9a6444d3adf1270=18 \
  [--rpc-url https://...] [--out data/recon/polygon_pos/logs/receipt.log]
```

- Fetches `eth_getTransactionReceipt` over JSON-RPC (`src/sources/evm-receipt.ts`).
- Decodes ERC-20 `Transfer`, Uniswap V2 `Swap`, and Uniswap V3 `Swap` logs
  (`src/recon/receipt.ts`, pure and injectable).
- Computes the wallet's net per-token deltas, assigns pool tokens by matching transfer
  amounts, and derives `outPerIn` plus `usdPerIn`/`usdPerOut` when decimals are supplied
  and one side is an address-verified stablecoin.
- Prints one JSON analysis line and writes the human log line to `--out`.

V0 scope: single EVM tx, V2/V3 only (no V4 PoolManager or Solana pre/post balances yet).
`tools/receipt.ts --db` persists evidence; `tools/recon.ts enrich --receipt-evidence`
consumes it conservatively for still-null leg USD values (same tx, wallet, token identity,
amount and decimals must match; mismatch leaves null with a reason). Multi-hop recovery
and V4/Solana receipt decoding remain future work.
