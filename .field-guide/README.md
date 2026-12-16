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
