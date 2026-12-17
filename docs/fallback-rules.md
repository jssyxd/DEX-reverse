# Recon history fallback rules

This reference defines how `tools/recon.ts history` and `ChainHistory` choose a data source, fail over, and report coverage. The executable ladder is `historyProviderOrder` in `src/sources/chain-history.ts`.

## Provider ladder

EVM wallets try the providers below in order for each stream: `flows` means token movements (`tokentx`), and `txs` means wallet transactions (`txlist`).

| Order | Provider | Chains | Streams | Notes |
|---:|---|---|---|---|
| 1 | Etherscan V2 | Every EVM chain in `ETHERSCAN_CHAIN_IDS` | flows, txs | Requires `ETHERSCAN_API_KEY`. The free plan rejects some chains with a typed refusal. |
| 1 fallback | Keyless Etherscan MCP | Every EVM chain in `ETHERSCAN_CHAIN_IDS` | flows, txs | Runs after V2 inside the `etherscan` provider. Shares the `et1\|` cursor format with V2. |
| 2 | Blockscout | Chains in `BLOCKSCOUT_HOSTS` | flows, txs | Skipped on hosts that are not configured. |
| 3 | Routescan | `eth`, `avax` (`ROUTESCAN_CHAIN_IDS`) | flows, txs | Other chains return `chain not supported` and are not in the ladder. |
| 4 | Public RPC | Chains in `RPC_HISTORY_NETWORKS` | flows only | Needs the wallet's token list from `trade_legs`. There is no transaction source. |

The provider ladder does not depend on data returned by an earlier source. `historyProviderOrder` lists only providers that can answer the requested stream.

## Etherscan V2 to MCP failover

The keyed V2 source is tried first when `ETHERSCAN_API_KEY` is set. The keyless MCP source is always the next Etherscan candidate.

Measured on 2026-12-16 with the free key: V2 answered `eth`, `arbitrum`, and `polygon_pos`, and refused `bsc`, `base`, `optimism`, and `avax` with `Free API access is not supported for this chain`. The keyless MCP source answered all seven chains for both streams.

- A retryable V2 failure falls through to MCP for that page. The next page tries V2 again.
- A non-retryable refusal that says the chain is not supported, or that the plan must be upgraded, marks the chain as V2-unsupported for the rest of the process. Later wallets skip V2 for that chain.
- A refusal is never recorded as an empty page. If every candidate fails, `callEtherscan` throws an error that names each candidate and its message.
- V2 and MCP share the `et1\|` cursor format. A failover resumes at the same page and block window. A cursor from another provider is restarted from the tip.

## Failure classification

| Result | Classification | Action |
|---|---|---|
| HTTP 429 or 5xx | Retryable failure | Back off, then fail over. |
| HTTP 403 with `Just a moment` or `Cf-Mitigated: challenge` | Cloudflare challenge | Retry at most `challengeAttempts` times, then fail over. |
| HTTP 404 `default backend - 404` | Missing instance | Do not retry. Omit the host or fail over. |
| `Free API access is not supported` | Plan limitation | Disable V2 for that chain in this process, then fail over to MCP. |
| Body says `no transactions found` or `no records found` | Empty exhausted page | Return an empty page with `next: null`. |
| Empty result with a non-null next cursor | Intermediate page | Continue paging. |
| Empty token list for public RPC | Missing prerequisite | Throw `public RPC history needs a token list`; do not return an empty page. |

## Coverage truth

A wallet is complete only when all three conditions hold.

1. `reachedSince` is true because the stream returned `next: null` or an item older than `sinceSec`.
2. `truncated` is false.
3. `errors` is empty.

A deadline, page cap, record cap, or provider error sets `truncated: true` when the window was not reached. A failed fetch leaves the saved cursor in place so the next run resumes from the failed page. Re-running `history` skips a wallet only when the stored coverage has a `source` marker and is complete.

The log stage renders a wallet log only when `listTradesInWindow` returns at least one event. A summary log keeps every row, with `logFile=-` for a wallet with no events.

## Solana

Solana uses its own adapter in `src/sources/solana.ts`.

- RPC mirrors come from `SOLANA_RPC_URLS`: `api.mainnet-beta.solana.com`, `solana-rpc.publicnode.com`, `api.zan.top/solana-mainnet`.
- A rate-limited or failed mirror moves to the next mirror. The working mirror stays preferred for later calls.
- `SOLANA_PAGE_SIZE` bounds the signature page size. Lower it when a wallet's transaction walk would exceed the run timebox.
- RPC errors throw. They never produce an empty exhausted page. Failed signatures are skipped because they did not execute.
- `SolanaHistoryOptions.sinceSec` (passed through `ChainHistoryOptions.sinceSec` by `tools/recon.ts history`) prunes signature entries before `getTransaction`: entries with `err !== null` or a known `blockTime > 0 && blockTime < sinceSec` are dropped, while `blockTime === 0` stays conservative and is fetched.
- If any raw page entry has a known `blockTime < sinceSec`, the page returns `next: null` (window reached). Otherwise `next` is the last raw signature of a full page or `null` for a short page; the cursor counts raw entries, not the filtered list, so pruning does not break pagination.

## Operational runbook

1. Load `dex-reverse.env` so `ETHERSCAN_API_KEY` reaches the process.
   Set `RECON_ETHERSCAN_MCP_DISABLED=1` to skip the keyless Etherscan MCP proxy on chains with another keyless source (optimism Blockscout, avax Routescan); this avoids consuming the proxy's shared hourly cap.
2. Use a fresh database or `--force` when replacing old coverage rows that lack a `source` marker.
3. Pass `--db` to `discover` when the public RPC fallback needs `trade_legs` seeded from GeckoTerminal.
4. Set `--price-budget 0` when USD prices are not needed and GeckoTerminal pacing would dominate the run.
5. Keep `--max-seconds` and page caps finite. A partial result with `truncated: true` is a valid result; a silent zero is not.
