# Birdeye API field guide

Append-only. Short dated entries with paths, commands and error strings. No opinions.

## 2026-12-13 — Basics

- Base `https://public-api.birdeye.so`. Every request needs `X-API-KEY`, `x-chain: solana` and `accept: application/json`.
  Header names are case-insensitive: urllib sends `X-api-key` and the API accepts it.
- Free tier: 60 requests per minute for all keys together. Measured: HTTP 429 after about 45 requests in a few
  minutes, sent from several client instances that each had their own 60-per-minute limiter.
- An error arrives as JSON on a 4xx status: `{"success":false,"message":"..."}`. A 200 can carry `success: false` too.
- **An unknown query parameter is ignored silently.** `top_traders?...&bogus_filter=5` returned the same 10 rows.

## 2026-12-13 — top_traders

- `GET /defi/v2/tokens/top_traders?address=&sort_by=&time_frame=&offset=&limit=`
- **`limit` is 1-10.** `limit=20`, `limit=11` and `limit=0` all return HTTP 400
  `limit should be integer, range 1-10`. `offset` pages: `offset=10` returned the next ten rows.
- `sort_by`: volume, trade, total_pnl, realized_pnl, unrealized_pnl, volume_usd, hold_volume.
  Anything else returns HTTP 400 `sort_by invalid format`.
- `time_frame`: 30m, 1h, 2h, 4h, 6h, 8h, 12h, 24h, 2d, 3d, 7d, 14d, 30d, all_time.
  Measured working: 30m, 24h, 7d, 30d, all_time. `1d` returns HTTP 400 `time_frame invalid format`.
- Filters: min_trade, max_trade, min_volume, max_volume, min_volume_usd, max_volume_usd, min_realized_pnl,
  max_realized_pnl, min_unrealized_pnl, max_unrealized_pnl. `min_trade=5` and `min_volume_usd=100000` both
  narrowed the JUP list.
- Response: `{"success":true,"data":{"items":[...]}}`. Item keys: tokenAddress, owner, tags, type, trade,
  tradeBuy, tradeSell, volume, volumeBuy, volumeSell, volumeUsd, volumeBuyUSD, volumeSellUSD, totalPnl,
  unrealizedPnl, realizedPnl, holdVolume, holdVolumeUsd, holdAvgPrice, avgBuyPrice, avgSellPrice,
  firstTradeUnixTime, lastTradeUnixTime, isScaledUiToken, multiplier.
- `type` echoes the `time_frame`. `totalPnl` is `realizedPnl + unrealizedPnl`.
- **`firstTradeUnixTime` is the wallet's first trade on the token ever, not the start of the window.**
  In a 30d request the ages ran from 26 to 1938 days, median 306. `lastTradeUnixTime` was inside the window
  in every row.
- `tags` seen: sniper, dev, bundler, smart_trader, fresh. An empty list is common.
- The list is the top `limit` rows by `sort_by` and nothing else. It is not a census of the token's traders.

## 2026-12-13 — markets

- `GET /defi/v2/markets?address=&sort_by=&sort_type=desc&limit=`
- `limit` is 1-20. `limit=100` returns HTTP 400 `limit should be integer, range 1-20`.
- Response: `{"success":true,"data":{"items":[...],"total":n}}`. JUP returned 20 items of `total` 4208.
- Item keys: base and quote (each address, symbol, decimals, icon), name, source, address, price, liquidity,
  volume24h, trade24h, uniqueWallet24h, createdAt, and the change-percent fields.

## 2026-12-13 — trader txs

- `GET /trader/txs/seek_by_time?address=&offset=&limit=&after_time=|before_time=`
- `limit` is 1-100. `limit=101` returns HTTP 400 `limit invalid format`.
- **`offset + limit` is capped at 10000.** `offset=9901&limit=100` returns HTTP 422
  `The number of records exceeds 10000`. `offset=9900&limit=100` is accepted.
- **`after_time` and `before_time` cannot both be sent.** Both together return HTTP 422
  `one of either before_time or after_time`. `after_time` is a lower bound and `before_time` an upper bound.
- Rows are newest first. `data.has_next` was true on every full page.
- All 953 rows measured across three wallets had `tx_type: "swap"`. `type_swap` was always `to` on one side
  and `from` on the other, and `ui_amount` was positive on both sides.
- `volume_usd` is the swap's notional. `base.ui_amount * base.price` differs from it by up to 3.7 %.
- **The base side is not the traded token.** A pool names its own base, so the base was USDC or USDT in 34 of
  100 rows for E4KNYA8V and 33 of 53 for CxmDPP2j, and the only JUP row in E4KNYA8V's 100 was a quote side.
  `sol.fetch_trades` returns one record per side for that reason.
- `source` values seen: whirlpool, raydium, raydium_clamm, raydium_cp, meteora_dlmm, pump_amm, pump_dot_fun,
  solfi_v2, bisonfi, zerofi, scorch, flint, byreal, pancakeswap_v3, kipseli, jupiter_lend_dex, deriverse, jupiterz.

## 2026-12-13 — The /v1 paths

- `GET /v1/wallet/tx_list` on a free key returns HTTP 401
  `{"success":false,"message":"Your API key lacks sufficient permissions to access this resource."}`.
- Other old `/v1` paths return HTTP 301 to `https://docs.birdeye.so`. `/v1/trader/txs/seek_by_time` and
  `/v1/defi/token_overview` both did.
- urllib follows that 301 and receives HTML, so a stale `/v1` path surfaces as
  `BirdeyeError: ... returned a body that is not JSON` and not as a redirect.

## 2026-12-13 — A wrong mint looks like no traders

- An address that is not base58 (it contains `0`, `O`, `I` or `l`) returns HTTP 400 `address is invalid format`.
- An address that is valid base58 but unknown to Birdeye returns HTTP 200 with an overview of nulls and
  `holder: 0`. `top_traders` on it returns HTTP 200 and an empty list.
- Four addresses that had been recorded as real mints failed one of the two. The real mint was confirmed on
  `token_overview` by symbol and name, and on `https://lite-api.jup.ag/tokens/v2/search`:
  - PYTH `HZ1JovNiVvGrGNiiYvEozEVgZ2xWzS8R7p5WyN5S9SsQ` (200, nulls) is `HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3` (Pyth Network)
  - RAY `4k3Dyjzvzp8eMZW7bJvonLHiPaWaT5ghQtwB4ZXUM1H` (400, and it decodes to 31 bytes) is `4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R` (Raydium)
  - ONDO `ONTkKEq95qPQTUEjBNF2xGCpwcgicwYFKp8gQpcdTe` (400, contains `O`) is `ondohH8Vssxiqcy5u6Efi4AYN17KZrzQtv2a91dnrgW` (Ondo)
  - USDY `5cPbF4hFwbL9nNaG5t9xEzRQELJKfBz9xvzBMzWPTPu` (200, nulls) is `A1KLoBrKBde8Ty9qtNQUtq3C2ortoC3u7twggz7sEto6` (Ondo US Dollar Yield)
- The wrong PYTH and RAY addresses share a prefix with the real ones. Nothing raises when a mint is wrong;
  the token simply contributes no rows.

## 2026-12-13 — What the top traders look like

Measured over the eight curated tokens with `sort_by=realized_pnl` and `limit=10`, one run per window.
Turnover is `volumeUsd / realizedPnl` summed over the tokens a wallet appeared on. The captures are
`data/raw/birdeye/top_traders_*_time_frame-<window>.json`.

- 24h, 65 wallets: `101 138 149 166 184 232 274 ... 15467452`. No wallet was under 100.
- 7d, 68 wallets: `3 20 25 26 36 48 48 51 52 53 54 59 64 68 76 76 83 | 114 116 118 | 154 162 ... 477479`.
- 30d, 70 wallets: `7 11 12 18 19 21 22 23 25 27 28 28 30 31 33 37 44 48 53 53 53 55 56 57 57 59 65 83 84 86 |
  114 | 178 247 248 270 290 316 334 350 385 | 580 706 | 1837 ... 170035`.
- Wallets passing a turnover cap, with at least 10 trades:

  | Window | cap 20 | cap 50 | cap 100 | cap 150 |
  | --- | ---: | ---: | ---: | ---: |
  | 24h | 0 | 0 | 0 | 1 |
  | 7d | 1 | 2 | 5 | 7 |
  | 30d | 2 | 7 | 18 | 19 |

- Over 24 hours the best realized PnL was 915 USD on SOL, 4,734 USD on JUP, and about 1 USD on PYTH, ONDO and USDY.
- **Turnover alone does not exclude every market maker.** In the 30d set, 2gF2drQYrkXJGXCAgkubt4jD38QkfcC6q9MdoRfW6JYG
  made 674,061 trades for 147,078,014 USD of volume and 1,704,947 USD realized, a turnover of 86.3.
- No 30d wallet with a turnover under 50 made more than 92 trades.

## 2026-12-13 — Raw captures

- `hlscan.birdeye.BirdeyeAPI` writes every response body under `data/raw/birdeye/` before it parses the body.
- The name is `{endpoint}_{address}_{sorted parameters}.json`, for example
  `top_traders_<mint>_limit-10_offset-0_sort_by-realized_pnl_time_frame-30d.json`.
- A name longer than 200 characters falls back to a digest of the query.
