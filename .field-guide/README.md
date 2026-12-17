# Field guide

What workers on this repository learn the hard way. Entries are short, dated,
and cite the path or the error string. Workers never edit this file; the
captain appends to it.

## 2026-12-14 — Herdr dispatch needs HERDR_ENV

`herd-dispatch doctor` on this machine answers
`{"ok": false, "error": "not inside a Herdr pane (HERDR_ENV!=1)"}`.
The `herdr` CLI is installed at `C:\Users\da\AppData\Local\Programs\Herdr\bin`
and is on PATH, but a session that was not started under it cannot spawn
workers through the script. Use the harness's own sub-agent mechanism instead.

## 2026-12-14 — python3 on PATH is the Windows Store stub

`python3` resolves to `C:\Users\da\AppData\Local\Microsoft\WindowsApps\python3.exe`
and exits 9009 without running anything. Use `python`
(`C:\Users\da\AppData\Local\Programs\Python\Python312\python.exe`) for scripts
that ship with a skill.

## 2026-12-14 — GeckoTerminal rate limit is burst 3 then 20 seconds

The free tier answers three calls, then every call gets HTTP 429 with
`{"status":{"error_code":429,...}}` for about twenty seconds, with no
`Retry-After` header. Parallel probing of several networks looks like every
network is broken when only the first three worked. The engine paces calls at
`GECKOTERMINAL_MIN_INTERVAL_MS` and closes the host for twenty seconds after
a 429; see `src/net/http.ts`.

## 2026-12-14 — RouteScan mainnet covers three chains only

`https://api.routescan.io/v2/network/mainnet/evm/{chainId}/etherscan/api`
answers for chain id 1 (Ethereum), 43114 (Avalanche) and 5000 (Mantle).
Every other chain id returns HTTP 200 with the body
`{"status":"0","message":"chain not supported","result":null}`, which reads as a
success unless the body is checked. The other network groups (`testnet`,
`staging`) do not add Base.

## 2026-12-16 — Live recon source limits (measured)

`https://api.geckoterminal.com/api/v2/networks/eth/pools/<pool>/trades` returns 300 trade items whose attributes include `tx_from_address`, `volume_in_usd`, `from_token_amount`/`to_token_amount`, token addresses and prices, but no token decimals. `parseGeckoTrade` yields a `GeckoTradeDraft` without decimals; resolving decimals via tokenInfo costs a paced Gecko call (7s each), so discovery must rank by `volume_in_usd` without token lookups.

`https://eth.blockscout.com/api/v2/addresses/<addr>/transactions` returns 50 items per page, each with ISO `timestamp`, and a `next_page_params` object (`index`, `block_number`) as the cursor. Full 2-year history requires paginating back until item timestamps pass the cutoff.

## 2026-12-16 — Worktree tests

Herdr `--worktree` checkouts do not contain `node_modules/` (gitignored). Run `bun install` in the worktree before `bun test` / `bun x tsc --noEmit`. `.herd-swarm/decisions.md` is uncommitted in the main repo, so worker briefs point at the absolute main-repo path.

## 2026-12-16 — Worker CLIs

`herd-dispatch models --kind pi` and `--kind codex` respond. `claude` is not logged in. Use `pi` with `deepseek/deepseek-flash` or `codex` for implementation leaves.

## 2026-12-16 — Recon source failures on this network (measured)

GeckoTerminal shared-host limit behaves as ~2-3 successes per 20s; 8 parallel discover workers all failed with 429 after 5 retries; one sequential process at 7-10s pacing works (10 pools = 11 calls, 176-185s, 260-1686 unique wallets/chain depending on chain). 20-pool eth run exceeded 6 min.

Blockscout hosts: `eth.blockscout.com` and `explorer.optimism.io` return 200; `base/blockscout.com`, `arbitrum.blockscout.com`, `polygon.blockscout.com` return 403 Cloudflare "Just a moment..."; `avax.blockscout.com` returns 404 `default backend - 404`. `ChainHistory` swallows explorer errors as empty pages and falls back to public RPC, whose token list comes from store legs (empty for fresh recon) so those chains yield 0 rows with `reachedSince:true` and no errors. Solana public RPC (100 signatures/page + per-signature getTransaction) did not finish one wallet in 12 min.

Local CPU embedding: `systemctl --user status local-embedding.service`, health `http://127.0.0.1:8018/health`, model `Qwen3-Embedding-0.6B-Q` at `/v1`; RD-Agent uses `EMBEDDING_MODEL=litellm_proxy/Qwen3-Embedding-0.6B`.

## 2026-12-16 — Etherscan V2 free key refuses four chains; MCP serves them

With `ETHERSCAN_API_KEY` set, `src/sources/etherscan-v2.ts` gets `Free API access is not supported for this chain` from `api.etherscan.io/v2/api` for `bsc`, `base`, `optimism`, and `avax`; `eth`, `arbitrum`, and `polygon_pos` answer. The keyless `https://mcp-keyless.etherscan.io/mcp` adapter answers all seven chains for `get_token_transfers` and `get_transactions`. `ChainHistory` now falls back from V2 to MCP inside the `etherscan` provider and caches V2-unsupported chains per process.

Blockscout still answers 403 Cloudflare on `base`/`arbitrum`/`polygon` and 404 on `avax`. `optimism` Blockscout and `avax` Routescan answer. Solana `api.mainnet-beta.solana.com` returned 429 for `getSignaturesForAddress` while `solana-rpc.publicnode.com` and `api.zan.top/solana-mainnet` answered; `SOLANA_PAGE_SIZE` limits the 1000-signature walk.

## 2026-12-16 — Long multiline herdr prompts can stall omp workers as unsent drafts

`herd-dispatch assign --message-file <long brief>` for `--kind omp` can return
`delivery: unconfirmed` / `agent_prompt_stalled` with the pane stuck idle, the full
brief visible as a `📄 #1` document preview and no turn started (verified on 4/5 workers;
the pane shows only the welcome screen and the draft). A single-line `--message` pointing
at the brief file (e.g. "Read <abs input.md> and execute it exactly ...") started all of
them with `delivery: confirmed`. Do not resend blind; inspect the pane and respawn the
stalled worker with a one-line pointer if it never leaves the welcome screen.

## 2026-12-16 — Sourcing dex-reverse.env pollutes the persistent shell for tests

Sourcing `dex-reverse.env` in the persistent bash session exports `ETHERSCAN_API_KEY`
(and proxy vars). Tests that inject a fake `fetch`/V2 envelope then see a live key and
attempt Etherscan V2, producing failures like `etherscan-v2: unexpected url
https://api.etherscan.io/v2/api?...` or extra provider errors. Run tests with
`env -u ETHERSCAN_API_KEY bun test ...` (or unset the env vars first).

## 2026-12-16 — Binance Vision spot 1m zips mix ms and µs timestamps

Newly downloaded Binance Vision spot 1m klines from 2025-01 on use microsecond
`open_time` (e.g. `SOLUSDT-1m-2026-01.zip` row0 `1767225660000000`), while older
BTCUSDT/ETHUSDT zips and daily Nov 2026 files use milliseconds (and have a CSV header,
contrary to some docs). Normalize by magnitude (`ts > 1e14` → `ts/1000`) before any
ms-window filter; otherwise 2025+ rows are silently dropped (`rows=67146` instead of
~1.07M over 2024-12..2026-12).

## 2026-12-16 — OKX history-candles returns in-progress bar; archive days are UTC+8

`/api/v5/market/history-candles` includes the current incomplete bar with `confirm="0"`
at index 0 — exclude it when building closed bars/price DB. Official OKX static archive
(`/api/v5/public/market-data-history` module=1/2/3/11) interprets daily/monthly dates in
**UTC+8** and daily candles are cheaper than REST paging; `history-candles` max limit is
300 (not 100), 20 req/2s.

## 2026-12-16 — Spoofed token symbols in recon DB; address allowlists required

Real recon legs include thousands of fake `BNB` tokens on BSC, fake `ETH`/`AVAX`/`OP`
contracts and zero-width lookalikes; Solana legs all have `symbol=null` (604/1108 are
native `token=""` decimals 9). Never map canonical/stable identity by symbol; use
per-chain address/mint allowlists (`TOKEN_ASSETS`/`STABLE_TOKENS` in
`src/recon/enrich.ts`). `decimals=0` means unknown (spam airdrops), not 1.

## 2026-12-16 — Enrichment resume/cursor semantics

CLI `enrich` requires `--price-db` or `RECON_PRICE_DB`. Wallet `complete` now comes from
`NativeHistoryResult.internalComplete` (an internal provider returned a complete stream);
fallback warnings such as free-plan V2 refusal or MCP hourly cap stay in `errors` but do
not block completion. Cursor JSON includes `noNative`; a `--no-native` complete wallet is
reprocessed by a later normal run. Wrap/unwrap records have `action=wrap_unwrap`,
`volumeUsd=null`; `Store.listTrades` no longer synthesizes volume from legs
(`volumeUsd = stored trades.volume_usd` only).

## 2026-12-16 — iflow/database is CIFS; never point enrich at price_bars.sqlite over it

`/home/da/桌面/iflow` is a CIFS mount (`//192.168.1.6/iflow`) with ~70–95ms random
read latency; point queries on the 1.17GB `price_bars.sqlite` made enrichment ~5min per
wallet. `openPriceDb` now lazy-loads sibling binary series
`<db_dir>/price_series/<ASSET>.f64` ([ts_sec, close] little-endian float64 pairs). A
local fast copy lives at `repo/data/prices/price_bars.sqlite` (schema-only) +
`repo/data/prices/price_series/*.f64`; pass that path to `--price-db` for runs. Avoid
full-table `GROUP BY`/per-source `WHERE` scans over CIFS sqlite in verify scripts (use
parquet footer stats + point queries instead). `data-series` runs `series` twice for
idempotence; each full verify pass over parquet reads ~500MB on CIFS (~2.5 min).

## 2026-12-17 — swap side is wallet view; clear persisted derived side before --force

- Leg `direction=in` means wallet received; **standard side** is `quote out + non-quote in = buy`, `quote in + non-quote out = sell`. Round 3 had this inverted in both code and tests; tests seeded `in WETH / out LONG` as "buy" and hid it. Always write a real buy fixture (`out USDC/WETH, in token`) and a real sell fixture.
- `Store.upsertTrade` COALESCEs `trades.side`; old derived side is indistinguishable from source side. Before `--force` re-enrichment after a side-rule change, clear `trades.side` only for sources that cannot supply side (`source <> 'geckoterminal'` in current recon DBs), then verify before/after counts.
- `trade_legs.usd_value` from an earlier enrichment pass becomes `usdSource:"provided"` on rerun; requirements treats provided USD as known, so run `requirements` on a raw/pre-enrich DB for planning (swap-implied/unpriced counts) and after enrich for canonical asset coverage.
- Solana `walletTransactions` method requires D28 program parsing; pre-D28 DBs have `method=null` for all Solana rows, so screening falls back to paired-swap ratio when `activeTxCount === 0`.
