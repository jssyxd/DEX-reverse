# Public DEX leaderboard sourcing — synthesis across four research leaves

Date: 2026-12-17. This report combines four parallel public-source surveys:
`leaderboard-web.md` (platforms/APIs), `leaderboard-datasets.md` (datasets & DEX analytics),
`leaderboard-social.md` (communities/SNS), and `leaderboard-opensource.md` (GitHub/SDKs/skills).
Those reports keep the raw evidence, URLs, probes, and caveats; this file is the decision
record for the `src/sourcing` module and the verification loop.

## 1. What actually exists (ranked by automation value)

### A. Keyless programmatic APIs — best first adapters
1. **Hyperliquid official leaderboard JSON** — `https://stats-data.hyperliquid.xyz/Mainnet/leaderboard`
   (HTTP 200, ~39.8 MB, `leaderboardRows[].ethAddress`, PnL/ROI/volume by day/week/month/allTime,
   `displayName`; public no auth, `Accept-Ranges` works). Perps only; EVM-format addresses;
   selection-bias caveat: top PnL is not the same as copyable edge.
2. **Binance Web3 leaderboard BAPI** — `GET https://web3.binance.com/bapi/defi/v1/public/wallet-direct/market/leaderboard/query/ai?chainId=CT_501&period=30d&tag=ALL&sortBy=0&orderBy=0&pageNo=0&pageSize=20`
   (HTTP 200 no auth; chainIds `56` BSC, `CT_501` Solana, `8453` Base, `1` Ethereum; fields
   `address`, `addressLabel`, `realizedPnl`, `realizedPnlPercent`, `totalVolume`, `winRate`,
   `totalTxCnt`, tags, dailyPNL). Undocumented BAPI: pin and monitor.
3. **Orderly public query API** — `POST https://api.orderly.org/v1/public/query` with
   `{"type":"topAddresses","symbol":"PERP_BTC_USDC","sort_by":"pnl_7d","limit":50}` (topAddresses
   response verified; no auth; perps DEX; 30-min cache; limit 1..200).
4. Key-gated but documented: Nansen Smart Money/Hyperliquid PnL leaderboards (free
   trial credits; internal-use/restrictive terms), OKX Onchain OS Smart Money
   (100K free Premium calls/month, HMAC), Dune Results API/CSV (trial/paid plan;
   no scraping), Birdeye wallet leaderboard, SolanaTracker `/v2/pnl/leaderboard/top`,
   Vybe `/v4/wallets/top-traders`, Moralis per-token top traders, CoinGecko Pro
   `top_traders`, Bitquery/DEXRabbit (volume, not PnL), Allium/Covalent (no discovery).

### B. Public SSR HTML leaderboards — live-verified, no login
- Thrive.fi `/leaderboards/hyperliquid` (738 strict EVM addresses) and `/leaderboards/photon`
  (100 strict Solana addresses after script stripping), plus `/leaderboards/gmgn`, `/bloom`.
- KolScan `/leaderboard` (full Solana addresses in `/account/...` links; PnL SOL).
- SolanaTracker `/leaderboard/pnl` and per-platform boards.
- DexTrading `/top-traders` (EVM + Solana; PnL/ROI/win rate/volume/trades/hold).
- Subglow `/copy-trading/leaderboard/{24h,7d,30d}`; uwuu.ai `/traders` (1,580 wallets).
- Openchainbench `/perps/leaderboard`; SoDEX `/leaderboard`; RiseScreener `/events`;
  OKX copy-trade Solana page (SSR links/embedded JSON contain addresses; its API is x402
  paywalled).
- CoinMarketCap DexScan top-traders, Arkham DEX leaderboard, Cielo Wallet Discovery,
  Photon/Axiom/GMGN/DEXTools/DexScreener top-trader tabs: browser/JS or Cloudflare/login
  gated; use only via public SSR aggregators or manual exports, never bypass access controls.

### C. Social/community leads — low trust, needs on-chain verification
- Telegram public previews (`t.me/s/solanawhaletracking`, `t.me/s/solana_whales_tracker`,
  etc.) expose full addresses in `solscan.io` hrefs while display text is truncated;
  fetch `t.me/s/<channel>` and extract links. Discord is login-gated/non-indexed.
- Reddit `r/copy_trade` daily tables (full Solana addresses + claimed risk/backtest),
  `r/solana` threads; use Redlib/public mirrors read-only; verify claims.
- X/Twitter via Lookonchain/Nansen articles/threadreader mirrors; direct X blocked.
- Chinese platforms: `jb51` "10大价值币/Meme币高手" full EVM addresses; Soldev/V2EX
  snippets; Bilibili video descriptions/OCR; Zhihu/Medium/Xiaohongshu mostly blocked or
  affiliate content. Xueqiu has no DEX wallet content.
- GitHub `nvimts/awesome-solana-smart-money` (`chain_fm.md`, 600 addresses, MIT),
  `agentmila/solana-market-makers` (entity/market-maker CSVs), `wallets-alpha/top-wallets`
  (194 wallets rich metrics, no license). Community/github lists are seeds, not truth.
- Competitions: Binance Wallet PnL competitions and OKX Boost expose leaderboard pages
  (addresses sometimes truncated or URL-linked); trading-competition PnL can include
  launchpad/wash/farming noise.

### D. Datasets & replays
- Kaggle `madeonsol/solana-smart-money-wallet-scores` sample (5,000 Solana wallets,
  `wallet_address`, SOL PnL/ROI/win rate/buys/sells/bundle_rate/bot_confidence; CC BY-NC-SA 4.0).
- HuggingFace `copytop/top-crypto-traders` `hyperliquid_traders` (48 addresses, CSV/Parquet,
  CC BY 4.0; fomo/pumpfun configs have handles, not addresses).
- HuggingFace `vanshb95/alphayou-hyperliquid-copyability-2026-09-17` + live CSV
  (`app.alphayou.net/best-hyperliquid-traders/data.csv`).
- Kaggle `kenmutisya/hyperliquid-top-traders-sample` (100 traders + positions CSV).
- Dune public queries `8817293` (EVM 30d), `7385701`/`7385703` (EVM 90d/7d),
  `5263787` (Solana alpha), `8749928` (Jupiter perps), `7357984` (Solana v2 snapshot),
  `8623408` (EVM alpha); use Dune export/API with a key and author attribution; no scraping.
- raw on-chain pool trade feeds (GeckoTerminal/DexScreener) can seed candidates by
  aggregating per-trader volume; this is the existing `recon discover` path.

## 2. Module implemented in this round

`src/sourcing/` + `tools/leaderboard.ts` + `config/sourcing-sources.json`:

- `SourceCandidate` normalizes `network`, canonical `address` (EVM lowercase; Solana
  exact base58), rank/PnL/ROI/volume/win-rate/trade-count/label/observedAt, source URL,
  confidence, verified flags, raw row.
- Adapters:
  - `file`: CSV / JSON / JSONL with column mapping, type parsing (`%`, `$`, K/M/B,
    accounting negatives), per-row error isolation.
  - `json-api`: manifest-driven URL, `jsonPath`, mapping, method/body, env-only headers,
    timeout; pure payload parser + injectable fetch; global manifest entries for
    Hyperliquid, Binance Web3 (4 chains), Orderly.
  - `html`: strict EVM/Solana address extraction from public SSR pages, strips scripts/
    comments/styles/base64, validates Solana base58 decodes to 32 bytes, dedupes first-seen,
    never expands truncated addresses; live-verified entries for Thrive, SolanaTracker,
    DexTrading, Subglow, uwuu, KolScan, Openchainbench, OKX copy-trade.
- `mergeCandidates`: dedupe `(network,address)`, multi-source evidence, deterministic score
  (source count + PnL/ROI/volume/win-rate/rank; missing metrics neutral), filters, and
  tier files `tier-10/100/1000/2000.txt` (canonical `${network}:${address}`).
- Manual/key-gated sources remain in manifest with honest `verified: false` and caveats;
  Dune CSV export workflow is documented in `config/sourcing-dune-example.json`.

## 3. Recommended operating loop

```
public leaderboards/communities/datasets
   -> tools/leaderboard.ts ingest + dedupe + score (verified source evidence)
   -> tier-N address files (canonical network:address)
   -> tools/recon.ts discover/history (on-chain facts, never trust claimed PnL)
   -> requirements screening (trader_candidate vs airdrop_noise; price coverage)
   -> enrich (+ receipt evidence / native legs / flags)
   -> ledger (FIFO episodes, unmatched outflows) -> long/short state & episode PnL
   -> candidate outcome table: rank addresses by verified on-chain copyability/risk
```

Rules:
1. Claimed metrics from social/leaderboard pages are untrusted metadata; only on-chain
   recomputation can rank a wallet as tradeable. Keep both claimed and computed fields.
2. Truncated addresses (e.g. `0x53D...AbB`, `4G5Fqe...mcbNqu`) are never expanded or
   guessed; resolve only through explicit explorer/href links or on-chain lookup.
3. Never use login, cookies, captcha bypass or scraping against a platform that forbids
   it; respect rate limits and licenses. `agent-reach` channel errors (RATE_LIMITED /
   UPSTREAM_BROKEN) stop that platform attempt.
4. Same EVM address on different chains is not merged until chain is known; EVM addresses
   from an unknown chain stay `unknown` and do not merge with chain-specific evidence.
5. Verify copyability beyond PnL: exclude MEV/sandwich bots, wash/farming loops, dust
   trades, relayer fee-payers, low-hold HFT, one-shot wallets; require active tx evidence
   (`method/nonce/fee`) and enough paired swaps (`requirements` screening).
6. Keep provenance per candidate (`sources[]`, `verified`, `confidence`, `sourceUrl`,
   `observedAt`); re-run sources on a schedule and diff tier membership.

## 4. Remaining work
- Add live pagination for Binance BAPI (`pageNo` loop) and Hyperliquid range/chunked
  parsing if the 40 MB full download is too slow for scheduled runs.
- Keyed adapters (Nansen/OKX/Dune/SolanaTracker/Vybe/Moralis) behind optional env keys;
  never put keys in manifests.
- HTML metric extraction for Thrive/SolanaTracker tables (currently address-first;
  metrics available in raw HTML fields and can be parsed in a follow-up).
- Feed verified on-chain ledger outcomes back into source scoring (source precision /
  copyability, not just claimed PnL).
- More social extraction (Telegram public previews, Reddit markdown tables, GitHub lists)
  as local CSV/JSON exports via `--input`; do not automate login-gated platforms.

## 5. Round 6 status (2026-12-17)

- Implemented bounded JSON-API pagination (Binance `pageNo` 0..2), optional
  HTTP cache (`--cache-dir`/`--cache-ttl-seconds`, secrets never stored), HTML
  table metric extraction (`table` manifest config), and keyed-source manifest
  entries (`runnable: false` until live-verified).
- Implemented ledger join (`--ledger`, `--min-onchain-pnl-usd`,
  `--min-onchain-trades`, `--require-onchain`): verified FIFO ledger PnL/win-rate/
  trade evidence is joined by `(network,address)` and combined 50/50 with claimed
  source score; unmatched candidates are unchanged.
- Added social/community export examples (`examples/sourcing/`) and
  `docs/sourcing-social-workflow.md` for Telegram/Reddit/GitHub/Dune exports.
- Still open: Hyperliquid 40MB range/chunk caching; live HTML table configs after
  layout verification; keyed request bodies/signatures (OKX HMAC etc.).
