# Round 7 decisions (2026-12-17)

Goal: finish the remaining audit gaps from Round 4, audit Rounds 5–6, and push the
verified tree to GitHub.

## D31 — Quote-tier side semantics
- Quote priority: stablecoin (tier 0, address allowlist) > wrapped/native major (tier 1,
  native sentinel or chain wrapped-native address) > other canonical major (tier 2,
  e.g. WBTC/BTC.b or bridged ETH on Polygon).
- For swaps with all `decimals > 0`: compute the minimum tier on each side. Different
  tiers resolve `buy`/`sell` for the lower-tier (base) side; equal tiers, no quote tier,
  wrap/unwrap and non-swaps stay `null`. Source-provided side still wins.
- Data correction: clear derived `trades.side` (`source <> 'geckoterminal'`) before
  `--force` re-enriching; data backups live under `data/recon-pre-*`.

## D32 — Solana token metadata and liquidity
- `src/sources/solana-token-metadata.ts`: boundary-parse Jupiter tokens-v2 items into
  `{mint,symbol,name,decimals,isVerified,liquidityUsd,firstPoolId,tags}`; cache file is
  `{updatedAt, tokens}` written atomically.
- `fetchSolanaTokenMetadata` reuses cache, fetches per mint with bounded concurrency
  (default 2), retries 429/5xx/network/invalid JSON with exponential backoff (3 retries,
  honors numeric `Retry-After` ≤ 5000ms), and records per-mint errors without stopping.
- `tokenHasLiquidity` needs `firstPoolId` and positive finite `liquidityUsd`;
  `isLikelySpamToken` is cached metadata with neither liquidity nor verification.
- History integration: built-in WSOL/USDC/USDT symbols win; unknown mints use the cache;
  fee-payer program labels (Jupiter/Pump.fun/Raydium/Orca/Meteora or first non-infra id)
  remain on new history fetches. CLI adds `solana-metadata` and
  `history --solana-metadata`.

## D33 — Audit fixes from independent review of 6cc4ba9..3f026c6
- `parseLedgerReports`: whole-document JSON parse first (pretty arrays/objects), JSONL
  line fallback with line numbers.
- `buildLedger`: rejects mixed `(network, wallet)` trades or options mismatch instead of
  cross-matching lots; unmatched outflow `usdValue` is proportional unmatched proceeds.
- HTML table: header-only tables return clean empty candidates; cache writes are
  best-effort in HTML and JSON-API adapters; markdown row errors include `page N`.
