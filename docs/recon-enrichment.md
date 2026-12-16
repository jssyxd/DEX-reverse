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
`--method-cache <path>`. `RECON_PRICE_DB` is the fallback when `--price-db` is absent.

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
from the enriched store), so reruns are byte-identical.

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
  "legs": [
    {
      "direction": "in | out",
      "token": "0x... or null (native)",
      "symbol": "USDC",
      "decimals": 6,
      "amountBaseUnits": "1000000",
      "amountHuman": "1",
      "usdValue": 1
    }
  ],
  "source": "etherscan"
}
```

`feeNative` is a decimal string in `trade-records.jsonl` (bigint serialized by replacer);
`null` when unknown.

## Semantics (frozen in `.herd-swarm/decisions-round3.md` D19–D23)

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
token legs have `symbol=null` so mints are mapped explicitly (wSOL, USDC, USDT).

**Decimals guard.** `decimals == 0` means unknown, not 1. Such legs are never priced; a
swap containing any `decimals <= 0` leg gets `side=null`.

**Action / pairing / side / volume.**
- `pairing` derives from leg directions: both = `paired`, one = `partial`, none = `unknown`.
- `wrap_unwrap`: both directions exist and all legs share the same non-stable underlying
  asset category (native ↔ wrapped native). `side=null`, swap volume excluded.
- `action=swap` otherwise when both directions exist; transfer_in/out for one side.
- `side` only for swaps: quote = address-verified stable or native/wrapped major
  (ETH/WETH, BNB/WBNB, POL/WPOL/MATIC/WMATIC, AVAX/WAVAX, SOL/WSOL, BTC/WBTC/cbBTC/BTC.b).
  quote in + non-quote out = `buy`; quote out + non-quote in = `sell`; otherwise null
  (including quote↔quote swaps such as WETH/USDC).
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
  asset TEXT NOT NULL,      -- BTC, ETH, BNB, SOL, AVAX, ARB, OP, POL, LINK, UNI
  ts INTEGER NOT NULL,      -- unix seconds (bar open time)
  close REAL NOT NULL,
  source TEXT NOT NULL,     -- binance_vision | binance_api | okx_history
  PRIMARY KEY (asset, ts, source)
);
```

`openPriceDb(path, {maxAgeSec})` fails clearly when the file/table is missing and queries
the latest bar with `ts <= tradeTs` and `ts >= tradeTs - maxAgeSec`.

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
- Solana token legs keep `symbol=null`; pricing/side use mint allowlists.
- Provider errors (e.g. keyless Etherscan MCP hourly cap, public RPC archive refusal on
  Base) leave `complete:false` and partial native data until a successful rerun.

## Research

Open-source and community research used to freeze these rules is in
`research/recon-enrichment-research.md` (evm-indexer leg verification, rotki spam
heuristics, eth_defi fee-on-transfer, Indexbase internal-tx semantics, Triport Solana
balance deltas, Dune/DefiLlama volume conventions, Arkham/GoldRush x.com threads).
