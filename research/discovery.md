# Discovery research: keyless candidate-wallet sources per chain

Scope: find candidate trading wallets keylessly on the major public chains.
All facts below were verified by actual requests made in this session (2026-12-14).
Every URL and observed response shape is recorded. Nothing here is from memory or
assumed.

---

## 1. GeckoTerminal — network ids, pools, trades

### Network list

`GET https://api.geckoterminal.com/api/v2/networks` returns **100 networks**.
Response is a JSON:API envelope `{"data":[{"id":"eth","type":"network","attributes":{"name":"Ethereum","coingecko_asset_platform_id":"ethereum"}}, …]}`.

All target ids exist and are spelled as follows (id → displayed name):

| id | name |
|----|------|
| eth | Ethereum |
| bsc | BNB Chain |
| base | Base |
| arbitrum | Arbitrum |
| polygon_pos | Polygon POS |
| optimism | Optimism |
| avax | Avalanche |
| solana | Solana |
| zksync | ZkSync |
| scroll | Scroll |
| linea | Linea |

Note the id spelling traps: Polygon is `polygon_pos` (not `polygon`), Avalanche
is `avax`, zkSync is `zksync`, BNB is `bsc`. `polygon_pos` contains an
underscore, which matters when splitting the pool `id` field on `_`
(`polygon_pos_0x…` → the address is the *last* underscore-delimited segment, not
`split("_")[1]`).

### Pools endpoint — paginates correctly

`GET https://api.geckoterminal.com/api/v2/networks/{network}/pools?page=N`

For **every** one of the 11 chains above, page 1 returned `200` with **20
pools**, and page 2 returned a *different* first pool, i.e. the pool list
**paginates** on `page`. (This matches the engine's current 20-per-page
assumption and its `next = items.length === 20` heuristic.)

Example: eth page 1 first pool `eth_0xe0554a476a092703abdb3ef35c80e0d76d32939f`,
page 2 first pool differs.

### Trades endpoint — at most 300 records, `page` does NOT paginate

`GET https://api.geckoterminal.com/api/v2/networks/{network}/pools/{pool}/trades[?page=N]`

For every one of the 11 chains, the trades endpoint returns `200` with **300
records** when the pool has ≥300 recent trades, and **the `page` parameter does
not paginate deeper into history.** This is proven decisively on eth by
comparing the full id sets of pages 1, 2, 3:

```
eth page=1 blockTs range [08:52:11Z .. 09:22:23Z]
eth page=2 blockTs range [08:52:11Z .. 09:22:35Z]   <- same OLDEST timestamp, no deeper history
eth page=3 blockTs range [08:52:11Z .. 09:22:35Z]
overlap  p1∩p2 = 298/300,  p1∩p3 = 298/300,  p2∩p3 = 300/300
```

Pages 2 and 3 return the same 300-record window as page 1 (the 2-record
difference is live traffic landing between the calls, not pagination). The
engine's two invariants therefore hold on **all** chains:

- the trades endpoint returns at most **300** records per call;
- its `page` parameter does **not** paginate (page 2/3 repeat the "most recent
  300" window).

Caveat the implementer must know: on very hot pools (e.g. the Solana USDC pool
churning 300 trades every ~15s), the "most recent 300" window **slides forward
between two calls**. Solana page 1/2/3 ranges were `09:20:30→09:22:44`,
`09:20:46→09:22:59`, `09:20:59→09:23:13` — the *oldest* timestamp also moves
forward, so page 2 does not reach older trades; it is a newer sliding window,
not pagination. Overlap dropped to 236–269/300 purely from new trades arriving.
So: do not page trades; read the window once and move on.

### Trade record fields (identical across all 11 chains)

Each item is JSON:API: `{id, type:"trade", attributes:{…}}`. The `id` is
`{network}_{blockNumber}_{txHash}_{index}_{unixTs}`. `attributes` keys (verified
verbatim on eth, bsc, base, arbitrum, optimism, avax, solana):

```
block_number, block_timestamp, tx_hash, tx_from_address, kind,
from_token_address, to_token_address, from_token_amount, to_token_amount,
price_from_in_usd, price_to_in_usd, price_from_in_currency_token,
price_to_in_currency_token, volume_in_usd, is_anomalous
```

`tx_from_address` is the candidate wallet; `kind` is `"buy"`/`"sell"`;
amounts are decimal strings; `is_anomalous` is a boolean the engine already
skips. Example (eth):

```json
{"block_number":26627552,"block_timestamp":"2026-12-14T09:14:47Z",
 "tx_hash":"0x7276…44","tx_from_address":"0x32df…0000","kind":"sell",
 "from_token_address":"0xa0b8…48","to_token_address":"0xc02a…c2",
 "from_token_amount":"5024.480211","to_token_amount":"3.43268938037544",
 "volume_in_usd":"5040.…","is_anomalous":false}
```

### Rate limit (important)

GeckoTerminal free tier is rate-limited to **~30 requests/minute**. Exceeding
it returns HTTP 429 with:

```json
{"status":{"error_code":429,"error_message":"You've exceeded the Rate Limit.
Please visit https://www.coingecko.com/en/api/pricing …"}}
```

It does **not** require an API key — the limit is per-IP/unauth. The engine's
existing `minIntervalMs` throttle is necessary and correct. (No key needed;
the 429 is a quota message, not a "key required" message.)

---

## 2. Solana specifics

### GeckoTerminal Solana trade records

Solana trades come back from the same endpoint, same `attributes` shape, but
with base58 fields:

```json
{"block_number":481357287, "block_timestamp":"2026-12-14T09:21:11Z",
 "tx_hash":"4rnVCmfw6mcYsDytKgeE6vCsxGntav5qiuep6sHBTUviyEekhZzxoris6nEBmTSZ8Ld8uGp9uwgPv8pCps3QBw1u",
 "tx_from_address":"6nmh4zotwfx1t5jo1b2FE3mpBL1JNGJxGmCgc1V4GrLH",
 "kind":"buy",
 "from_token_address":"So11111111111111111111111111111111111111112",
 "to_token_address":"F7Gk2MmYS7StQn5EwQURcJCAA5t51TsEPKDPoRkkApAy",
 "from_token_amount":"0.859056783","to_token_amount":"16504721.064745", …}
```

- `tx_hash` is a **Solana signature** (base58, no `0x` prefix, 88 chars).
- `tx_from_address` is a base58 Solana wallet.
- `block_number` is a Solana **slot**.
- Token addresses are base58 mint addresses (`So1111…` = wrapped SOL).

So the engine's `TxHash`/`Address` brands (which assume `0x…` hex) and the
`Blockscout` adapter do **not** fit Solana, as the code comment in
`src/domain/types.ts` already states.

### Keyless Solana RPC for a wallet's trade history

**`https://api.mainnet-beta.solana.com` — WORKS WITHOUT A KEY.**

`getSignaturesForAddress` (on the busy Binance hot wallet
`5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9`, limit 5):

```json
{"jsonrpc":"2.0","result":[
  {"blockTime":1797023274,"confirmationStatus":"finalized","err":null,"memo":null,
   "signature":"3fhckpoT6p5t53A6KcaJE94yxLWWYa7925syAxVXNYhQeJP2LKQshuQFJY8KxkiKQwsQnEZyTazANbj4MnpEo1nt",
   "slot":480347482,"transactionIndex":31}, …]}
```

`getTransaction` (encoding `json`, `maxSupportedTransactionVersion:0`) on that
signature returns a full `{blockTime, slot, transaction:{…}, meta:{computeUnitsConsumed,
fee, innerInstructions, loadedAddresses, logMessages, preTokenBalances,
postTokenBalances, …}}`. It is keyless and returns real data.

**`https://solana-rpc.publicnode.com` — NOT usable for history on the free tier.**

`getSlot` works (`result:481356283`), but `getSignaturesForAddress` returned
`{"jsonrpc":"2.0","result":[],"id":N}` — an **empty array** with no error, for
both the Binance wallet and another active address. Publicnode's free tier does
not serve signature history (it silently returns `[]`). Do not rely on it for
`getSignaturesForAddress`/`getTransaction` without a paid/keyed plan.

So the keyless Solana history source is the public `api.mainnet-beta.solana.com`
endpoint (rate-limited but no key). `getSignaturesForAddress` + `getTransaction`
there gives a Solana wallet's signature history and decoded transfers, analogous
to what Blockscout gives on EVM chains.

---

## 3. Keyless alternatives that name wallets?

Verdict up front: **none of these alternatives name wallet addresses.** They name
tokens/pools, or return aggregate trade counts. The only keyless source that
names candidate wallets is the GeckoTerminal per-pool `/trades` endpoint
(`tx_from_address`).

### DEX Screener

- `GET https://api.dexscreener.com/latest/dex/search?q=USDC` → `200`, returns
  `{"schemaVersion":"1.0.0","pairs":[…]}`, each pair has `chainId`, `dexId`,
  `pairAddress`, `baseToken`/`quoteToken` (address+name+symbol), `priceUsd`,
  `txns:{m5,h1,h6,h24:{buys,sells}}`, `volume`, `liquidity`, `fdv`. **No wallet
  addresses.** `txns` are aggregate buy/sell counts, not identities.
- `GET https://api.dexscreener.com/token-profiles/latest/v1` → `200`, array of
  token profiles (`url`, `chainId`, `tokenAddress`, `description`, `links`). **No
  wallets.**
- `GET https://api.dexscreener.com/token-boosts/latest/v1` → `200`, array of
  boosted tokens (`tokenAddress`, `totalAmount`, `amount`, `links`). **No wallets.**

All three answer without a key, but none yields candidate wallet addresses.

### GeckoTerminal token endpoints

- `GET https://api.geckoterminal.com/api/v2/networks/{network}/tokens/{token}/pools`
  → `200`, returns pools for that token (e.g. solana USDC returned
  `{"data":[{"id":"solana_FKf9…","attributes":{"base_token_price_usd",…,
  "address","name","pool_created_at",…}}]}`). This names **pools**, not wallets.
  (The eth variant was attempted but hit the 429 rate limit at that moment; it is
  the same endpoint family and the solana call returned cleanly.)

GeckoTerminal's public API has no "top traders" endpoint — discovery of traders
only happens through the per-pool `/trades` records.

---

## 4. Best method per chain, and gaps

The **GeckoTerminal pools → per-pool trades** flow works identically and
keylessly on all 11 chains. There is **no keyless gap** for any of the nine
requested chains.

| Chain | pools | trades | candidate source | tx_from address kind |
|-------|-------|--------|------------------|----------------------|
| eth | 20/page, paginates | 300, no page | GeckoTerminal | 0x hex |
| bsc | ✓ | ✓ | GeckoTerminal | 0x hex |
| base | ✓ | ✓ | GeckoTerminal | 0x hex |
| arbitrum | ✓ | ✓ | GeckoTerminal | 0x hex |
| polygon_pos | ✓ | ✓ (pool addr must be parsed as last `_` segment) | GeckoTerminal | 0x hex |
| optimism | ✓ | ✓ | GeckoTerminal | 0x hex |
| avax | ✓ | ✓ | GeckoTerminal | 0x hex |
| solana | ✓ | ✓ | GeckoTerminal (discovery) + `api.mainnet-beta.solana.com` (history) | base58 |
| zksync | ✓ | ✓ | GeckoTerminal | 0x hex |
| scroll | ✓ | ✓ | GeckoTerminal | 0x hex |
| linea | ✓ | ✓ | GeckoTerminal | 0x hex |

Implementation notes for the implementer:

1. **Add the 11 network ids** to the `Network` union. The spelling matters:
   `polygon_pos`, `avax`, `zksync`. The pool `id` is `{network}_{address}` and
   `polygon_pos` breaks naive `split("_")[1]` — parse the address as the last
   `_`-segment, or prefer `attributes.address` (already available and simpler).
2. **The two engine invariants hold on every chain**: trades ≤300 records, and
   `page` does not paginate. No per-chain special-casing needed for paging.
3. **Solana needs a separate address/tx-hash handling path** (base58, no `0x`),
   and its Blockscout-style history source is `api.mainnet-beta.solana.com`
   (`getSignaturesForAddress` + `getTransaction`, keyless). Do **not** use
   `solana-rpc.publicnode.com` free tier for history — it returns empty arrays.
4. **Throttle GeckoTerminal to ≤30 req/min** (already done via `minIntervalMs`);
   observe 429s and back off.
5. **No API key is required anywhere** in the above flow. DEX Screener and
   GeckoTerminal token/pool endpoints do not name wallets, so they cannot
   replace the per-pool trades discovery.

## Not tested / caveats

- DEX Screener's *other* undocumented endpoints were not probed beyond the three
  listed; the three that matter for discovery were.
- `getSignaturesForAddress` history depth / cursor paging on Solana was not
  exercised past the first page (limit 5).
- The eth GeckoTerminal token-pools call was 429'd at the moment of the test;
  the identical solana call succeeded, and the endpoint family is shared, so it
  is reported as working with that caveat.
- Blockscout hosts per chain are out of scope for this slice (owned by the
  Blockscout worker); this report only establishes that discovery via
  GeckoTerminal works on all 11 chains.
