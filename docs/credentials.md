# Credentials and data sources

No key is in this repository, and none is in its history. The keys live in an
`env/` directory on the machine that runs the scanner, and `env/` is not
tracked.

## The layout

The files are numbered by role and sourced in order.

    00-common.env          shared paths and project roots
    10-llm-primary.env     the model the pipeline uses
    11-llm-reviewer.env    the model that reviews a result
    12-llm-embedding.env   the embedding model
    20-data-cryptohftdata.env
    21-data-binance.env
    22-data-okx.env
    23-data-hyperliquid.env
    24-data-alpaca.env
    25-data-birdeye.env
    90-local.env           the keys themselves, and the ones that are not public

`90-local.env` holds the API keys and is the only file that carries secrets.
The others hold the endpoint documentation, the measured behaviour and the
non-secret settings.

To run anything that needs a key:

    set -a; . env/00-common.env; . env/90-local.env; set +a

## Birdeye

Measured on 2026-12-13 with a free-tier key.

    GET https://public-api.birdeye.so/defi/v2/markets
         ?address=<mint>&sort_by=liquidity&sort_type=desc&limit=20   -> 200
         data.items[] carries base, quote, name, source, address, price,
         liquidity, volume24h, trade24h and uniqueWallet24h.
         data.total is the number of markets.

    GET https://public-api.birdeye.so/defi/v2/tokens/top_traders
         ?address=<mint>&sort_by=realized_pnl&time_frame=24h&limit=20 -> 200
         data.items[] carries owner, trade, tradeBuy, tradeSell, volume,
         volumeUsd, totalPnl, realizedPnl, unrealizedPnl, holdVolume,
         holdVolumeUsd, avgBuyPrice, avgSellPrice, firstTradeUnixTime,
         lastTradeUnixTime and tags.

    GET https://public-api.birdeye.so/trader/txs/seek_by_time
         ?address=<wallet>&offset=0&limit=100                      -> 200
         data.items[] carries base and quote (symbol, address, decimals,
         ui_amount, price, type_swap), tx_hash, block_unix_time, tx_type,
         owner, source, volume_usd and volume.
         offset plus limit may not exceed 10000.

    GET https://public-api.birdeye.so/v1/wallet/tx_list
         -> a free key is refused: "Your API key lacks sufficient
            permissions to access this resource."
         The per-wallet route is /trader/txs/seek_by_time.

The old `/v1/*` paths answer 301 and redirect to the documentation site. The
live paths are under `/defi/`.

Headers on every request:

    X-API-KEY: <key>
    x-chain: solana
    accept: application/json

The rate limit is 60 requests a minute for all keys together, so the client
paces itself and treats a 429 as a signal to wait, not as an error.

## Hyperliquid

No key at all. The Info endpoint takes every read-only query, and the
leaderboard file is public. See `.field-guide/hyperliquid-api.md` for the
measured behaviour of each endpoint.
