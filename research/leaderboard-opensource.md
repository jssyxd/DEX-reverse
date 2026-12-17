# Open-Source DEX Leaderboard / Top-Trader / Copy-Trading Sourcing Survey

**Date:** 2026-12-17  
**Scope:** Open-source GitHub repos, SDKs, query projects, and agent skills that expose DEX leaderboards, top-trader wallet lists, wallet PnL rankings, or copy-trading address discovery across DexScreener, GeckoTerminal, GMGN, Birdeye, DEXTools, DeBank, Arkham, Nansen, Dune, Hyperliquid, and Solana smart-money trackers.

**Method:** Read `skill://agent-reach` and `skill://find-skills` first. Used `agent-reach github search` until its unauthenticated GitHub rate limit tripped, then public GitHub REST Search (`10 req/min`), `raw.githubusercontent.com`, `codeload.github.com` tarballs read in memory, Shields metadata, GitHub commit Atom feeds, Dune public query pages, and `npx skills find` (read-only; no `skills add`, no installs, no logins). Stars and last-commit dates are snapshots taken on 2026-12-17 and will drift. Last-commit date means the latest commit visible on `HEAD` via the repo Atom feed, not a review of code quality.

**Limitation:** Some web-search providers became rate-limited after the first queries. Several repos indexed by GitHub Search returned 404 or empty contents today; they are called out in [Unavailable, 404, and excluded](#unavailable-404-and-excluded). No repository was cloned to disk.

---

## 1. Findings that change the sourcing design

1. **DexScreener and GeckoTerminal have no official wallet-leaderboard endpoint.** Both official APIs expose pairs/pools/trades and token metadata. DexScreener top-trader data exists only through the site's browser UI or undocumented internal endpoints; GeckoTerminal requires aggregating pool trades by trader address. Any DexScreener leaderboard scraper is therefore fragile by construction.
2. **GMGN is the richest free wallet-address source, but the free path is unofficial.** Multiple active repos use GMGN's web API (`/defi/quotation/v1/rank/...`, `/defi/quotation/v1/smartmoney/...`, `/pf/api/v1/wallet/...`) with browser cookies, referer headers, and Cloudflare workarounds. GMGN also ships an official OpenAPI/CLI with an API key and paid plan tiers; that is the safer long-term adapter.
3. **Hyperliquid is the only high-quality keyless leaderboard found.** `https://stats-data.hyperliquid.xyz/Mainnet/leaderboard` returned a ~39.8 MB JSON object with full `0x` addresses and `day/week/month/allTime` PnL, ROI, and volume, plus `https://api.hyperliquid.xyz/info` for per-wallet positions. It is public and read-only, but ranking top wallets without a selection-bias adjustment overstates edge.
4. **Birdeye, SolanaTracker, Vybe, CabalSpy, Nansen, and GMGN OpenAPI expose cleaner official wallet rankings/PnL, but require keys and usually paid tiers.** Most open-source repos in this group are reference apps or SDKs, not standalone data sources.
5. **DeBank, Arkham, DEXTools, and Nansen Points repos are mostly enrichment or private-API tools, not clean discovery.** DeBank has portfolio/balance APIs and reverse-engineered signed web clients but no native trader leaderboard in the repos reviewed. DEXTools open-source wrappers cover pool/token rankings; a paid `/maker/top/{chain}/{pair}` route is listed by third-party indexes but not implemented in the wrapper. Arkham scraper code logs in with email/password against Google Identity Toolkit and calls the private web API. Nansen Points returns points-account `evm_address`/`solana_address`, not trading performance.
6. **Many repos have no license or are proprietary.** `nirholas/kol-quest` is explicitly “all rights reserved,” and several useful codebases (`0xdungki/smart-money-mirror`, `alexanderlmoran/copy-trades-bot`, `lings-coding/hyperliquid-leaderboard`, `Kelp1e/arkham-scraper`, etc.) have no license file. Reuse ideas and interface facts, not copied code, unless licensing is resolved.
7. **Profitable is not the same as copyable.** The strongest copy-trading repos add filters that reject HFT/MEV, relayer fee-payers, low-hold-time wallets, dust/whale trade sizes, and one-shot wallets. Reuse those gates on top of any leaderboard source.

---

## 2. Platform capability matrix

| Platform | Official/keyless path | Leaderboard / wallet-discovery endpoint | Wallet addresses? | Main cautions |
|---|---|---|---|---|
| **DexScreener** | No official leaderboard API | Site DOM (`dexscreener.com/{chain}/{pair}` top-trader tab) or undocumented `io.dexscreener.com/dex/log/amm/v4/uniswap/all/base/{pair}` | Only via scraping | No official endpoint; hashed CSS selectors; undocumented log endpoint; scrape ToS; low-maintenance repos |
| **GeckoTerminal** | Official API v2, no key | `GET https://api.geckoterminal.com/api/v2/networks/{network}/pools`, `.../pools/{pool}/trades`; aggregate by trader address yourself | Yes, from trade payloads (`tx_from_address`) | No leaderboard endpoint; free rate limit (~30 calls/min); wrappers mostly stale since 2024 |
| **GMGN** | Official OpenAPI/CLI with key; unofficial web API | Official: `gmgn-cli` market/portfolio/track/score flows. Unofficial: `/defi/quotation/v1/rank/{chain}/wallets/7d?tag=...&orderby=pnl_7d&direction=desc`, `/defi/quotation/v1/smartmoney/{chain}/walletNew/{addr}`, `/pf/api/v1/wallet/{chain}/{addr}/holdings` | Yes | Unofficial web endpoints use session cookies/Cloudflare/ToS risk; official API has paid plan rate limits and IPv4-only requirement |
| **Birdeye** | Official API key, paid qualification | `/defi/token_trending`, `/defi/v2/tokens/new_listing`, `/defi/v2/tokens/top_traders?address=...&time_frame=24h&sort_by=volume`, `/trader/gainers-losers?type=today&sort_by=PnL` | Yes (`owner`, top traders, gainers/losers) | API key required; top-trader/trader endpoints are plan-gated; ~50+ calls per full refresh |
| **DEXTools** | Official API key + plan | v2 wrapper covers `/ranking/{chain}/hotpools`, `/ranking/{chain}/gainers`, `/ranking/{chain}/losers`, pair/token/pool queries; third-party index lists `GET /maker/top/{chain}/{pair}` | Not in OSS wrapper; possibly via paid maker route | No maintained OSS top-trader scraper; verify `/maker/top` in primary docs/plan before relying on it |
| **DeBank** | Cloud Pro AccessKey; web API needs request signature | Cloud Pro: `https://pro-openapi.debank.com/v1/user/...`; reverse web API: `https://api.debank.com/user`, `/asset/net_curve_24h`, `/asset/total_net_curve` | Yes for a supplied address; no trader ranking found | No native leaderboard in reviewed repos; reverse web signing breaks; ToS/credential risk |
| **Arkham** | Private web API behind login; API may be paid | Scraper uses `https://api.arkhamintelligence.com/important_entities`, `/intelligence/search?query=`, `/intelligence/address/{address}?chain=` | Entity/address labels yes; not trader rankings | 2023 repo uses email/password Google login; private API; ToS/credential risk |
| **Nansen** | Official Nansen API key; CLI skill | `POST https://api.nansen.ai/api/v1/perp-leaderboard`, `/profiler/perp-positions`, `/profiler/perp-trades`; Points repo uses internal `https://app.nansen.ai/api/points-leaderboard/api` | Yes | Official API is paid; Points endpoint is internal/undocumented and not trading PnL |
| **Dune** | API key + credits; official CLI skill | SQL over `dex.trades` via Dune queries; e.g. query `8817293` (leaderboard), `5457897` (top DEX traders), `3868764` (Base token volume) | Yes (`wallet`, `wallet_address`, `trader_address`, `taker`, `tx_from`) | Methodology is query-specific; no streaming; cost/credits; public queries can change |
| **Hyperliquid** | Public, keyless | `GET https://stats-data.hyperliquid.xyz/Mainnet/leaderboard`; positions: `POST https://api.hyperliquid.xyz/info` with `{"type":"clearinghouseState","user":"0x..."}` | Yes (all `ethAddress`) | ~39.8 MB full payload; no server-side pagination; selection bias in top-PnL rankings |
| **SolanaTracker** | Official API key/subscription | `GET https://data.solanatracker.io/v2/pnl/leaderboard/kols`, `/v2/pnl/leaderboard/top`, `/v2/pnl/tokens/{token}/traders`, `/v2/pnl/tokens/{token}/first-buyers`, `/v2/pnl/wallets/{wallet}...` | Yes + identity labels | Paid plan; SDK has no LICENSE file; PnL v2 excludes native/wrapped SOL positions per README |
| **Vybe** | Official API key | `GET https://api.vybenetwork.xyz/v4/wallets/top-traders`, `/v4/tokens/{mint}/top-pnl-traders`, `/v4/wallets/{owner}/pnl`, `/v4/wallets/{owner}/pnl-ts`, `/v4/tokens/{mint}/top-holders` | Yes + related wallets | Paid API; example repos have no LICENSE file |
| **CabalSpy** | Official API key + public demo key | `GET https://api.cabalspy.xyz/v1/wallets/leaderboard`, `/v1/wallets`, `/v1/wallets/tracker`, `/v1/wallets/holdings`, `/v1/wallet/pnl_calendar`; demo at `https://demo-api.cabalspy.xyz/v1` | Yes + KOL/smart/whale labels | Demo key delayed/20 req/day; free key 1,000 req/month; `realized_pnl` in types is net flow (`total_sell - total_buy`) |

---

## 3. Repository comparison

### 3.1 DexScreener, GeckoTerminal, and GMGN

| Repo / URL | What it does + endpoint/parser | Wallet? | Stars | Last commit / Language | License | Reuse / cautions |
|---|---|---|---|---|---|---|
| [cycle-sync-ai/dexscreener-top-trader-scraper](https://github.com/cycle-sync-ai/dexscreener-top-trader-scraper) | Quart/Selenium/BeautifulSoup + Prisma app; scrapes DexScreener pair top-trader table for `30d/7d/3d/1d`; REST `GET /api/top-traders/<token>?period=&limit=` (max 30) | Yes | 1 | 2025-02-05 / Python | Not specified | Parses hashed CSS classes (`custom-1nvxwu0`, etc.) and stores rank, wallet, bought/sold amount+volume, PnL, unrealized, balance, txns. Very brittle, browser-dependent, no license. |
| [OmniacsDAO/DexLeaderboard](https://github.com/OmniacsDAO/DexLeaderboard) | Scrapes `https://io.dexscreener.com/dex/log/amm/v4/uniswap/all/base/{PAIR}` with `cloudscraper`/Brotli; parses binary actions `\x08swap`, `\x06add`, `\x07remove`; `calcLB.py` computes per-wallet PnL, holding time, liquidity contribution, badges | Yes (`MAKER`) | 1 | 2025-07-30 / Python | Not specified | Useful FIFO/lot accounting and badge logic; undocumented endpoint may break/404; no license; Streamlit/CSV pipeline. |
| [hi-tech-AI/dexscreener-api-to-get-top-traders](https://github.com/hi-tech-AI/dexscreener-api-to-get-top-traders) | Qt desktop app; DexScreener official `/token-pairs/v1/solana/{contract}` for pairs, then calls external `DEXSCREENER_REQUEST_URL/get-top-trader` and `GMGN_REQUEST_URL/get-wallet-info`; includes Birdeye and Bitquery top-trader scripts | Yes | 13 | 2025-04-02 / Python | Not specified | The top-trader backend services are not in the repo; depends on external services; not reusable as a standalone source. |
| [vincentkoc/dexscraper](https://github.com/vincentkoc/dexscraper) | Python SDK/CLI for DexScreener token discovery, filtering, OHLC/OHLCVT export; official API focus | No | 123 | 2026-12-14 / Python | GPL-3.0 | Best-maintained DexScreener repo here, but no wallet leaderboard. README explicitly warns the historical `wss://io.dexscreener.com/dex/screener/...` WebSocket now returns 404. GPL-3.0 copyleft. |
| [doffn/Dexscreen-scraper](https://github.com/doffn/Dexscreen-scraper) | Flask app; WebSocket + official `https://api.dexscreener.com/latest/dex/tokens/`; trending token/pair parser | No | 29 | 2026-08-17 / Python | Not specified | Pair/token market data only; stale WebSocket risk; no license. |
| [dineshpinto/geckoterminal-api](https://github.com/dineshpinto/geckoterminal-api) | Python sync/async wrapper for `https://api.geckoterminal.com/api/v2`; networks, pools, pool trades, OHLCV | Indirectly (pool trades) | 46 | 2024-12-14 / Python | MIT | Clean wrapper reference; need own wallet aggregation; last updated 2024, API beta disclaimer. |
| [Xusk947/GeckoTerminal-nodejs](https://github.com/Xusk947/GeckoTerminal-nodejs) | TypeScript SDK for GeckoTerminal API v2; models for DEX, network, pool, token, trade, OHLCV | Indirectly | 5 | 2024-04-14 / TypeScript | MIT | Same API surface; README warns breaking changes; stale. |
| [vishkrish200/dex-scraper](https://github.com/vishkrish200/dex-scraper) | Node/Puppeteer/axios scraper for GeckoTerminal pairs and last 1000 trades with trader details | Indirectly | 6 | 2024-09-19 / JavaScript | Not specified | Browser scraping where official trades API is simpler; stale, no license. |
| [Frisbiz/solscope](https://github.com/Frisbiz/solscope) | Flask CORS proxy over GMGN web API; front-end pulls top 200 from 6 GMGN leaderboards (`1d/7d/30d` PnL + WinRate) and trending token buyers; `walletNew`, `wallet_stat`, `wallet_activity` endpoints | Yes | 9 | 2026-02-25 / HTML+Python | Not specified | Rich wallet stats (realized PnL, win rate, avg hold time, trade count); uses `cloudscraper`, referer header. `/proxy?target=` is an arbitrary HTTPS proxy — do not expose it as-is. No license. |
| [nirholas/scrape-smart-wallets](https://github.com/nirholas/scrape-smart-wallets) | Five browser-console JS scripts; hooks `fetch`/XHR and calls GMGN from a logged-in tab; wallet rankings `GET /defi/quotation/v1/rank/{chain}/wallets/7d?tag={tab}&orderby=pnl_7d&direction=desc`, wallet detail `/defi/quotation/v1/smartmoney/{chain}/walletNew/{addr}`, holdings `/pf/api/v1/wallet/{chain}/{addr}/holdings?...`, KOL Twitter `/vas/api/v1/twitter/user/mine?...` | Yes + tags | 24 | 2026-12-10 / JavaScript | Apache-2.0 | Best endpoint map for GMGN web data; 8 smart-money tabs and buckets (`smart`, `kol`, `sniper`, `fresh`, etc.); retries 429/5xx; uses session cookies; ToS/Cloudflare fragility. |
| [syedbilalalam1/GMGNScraper](https://github.com/syedbilalalam1/GMGNScraper) | Playwright/Puppeteer stealth scraper; extracts wallet addresses from GMGN trade pages via DOM + clipboard, plus PnL/deployed-token panels; saves CSV/JSON | Yes | 7 | 2025-09-23 / Python+Node.js | Not specified | Committed `.sessions` / storage-state files in repo; stealth/proxy/CDP tricks; brittle and high ToS risk. Useful as a warning, not a base. |
| [logiover/gmgn-trending-memecoin-scanner](https://github.com/logiover/gmgn-trending-memecoin-scanner) | Docs/front-end for an Apify Actor with 8 modes: `trending`, `newPairs`, `walletLeaderboard` (50+ wallet fields), `buySignals`, `rugcheck`, `tokenHolders`, `walletPnl`, `signalsFeed`; chains SOL/BSC/ETH/BASE/TRON/MONAD | Yes | 2 | 2026-07-13 / Docs | MIT | Turnkey managed scraper; no API key claimed; actual implementation lives on Apify, so self-hosting/auditing is limited; platform/payment lock-in and scraping ToS. |
| [nirholas/kol-quest](https://github.com/nirholas/kol-quest) | KolScan leaderboard + GMGN smart-money wallet tracker; REST `/api/leaderboard`, `/api/top`, `/api/wallets`, `/api/wallet/:address`, `/api/gmgn/sol`, `/api/gmgn/bsc`, `/api/gmgn/wallet/:address`; MCP server; ships pre-scraped `output/kolscan-leaderboard.json` | Yes | 31 | 2026-12-17 / TypeScript | **Proprietary: “All rights reserved”** | Strong normalized data model (`KolEntry`, `GmgnWallet`, merge by `wallet_address`, add `kolscan` tag) and rich docs; **do not copy code/data** without permission. `nirholas/scrape-kolscan-wallets` redirects here. |
| [GMGNAI/gmgn-skills](https://github.com/GMGNAI/gmgn-skills) | Official GMGN OpenAPI CLI (`gmgn-cli` 1.7.5) + agent skills: market/trending/trenches, token, portfolio holdings/activity/stats/profits (1–100 wallets; 1d/7d/30d/all), wallet score/copy-tradeability, track smart-money/KOL trades, callouts, swap execution | Yes | 784 | 2026-12-16 / Python, JS/TS skills + npm CLI | MIT | Official route; requires `GMGN_API_KEY` at `gmgn.ai/ai`; public demo key is read-only/testing; plan-based leaky-bucket limits; CLI explicitly says IPv4 only. Prefer this over scraping if budget allows. |

### 3.2 Birdeye, Solana PnL, Hyperliquid, and copy-trading

| Repo / URL | What it does + endpoint/parser | Wallet? | Stars | Last commit / Language | License | Reuse / cautions |
|---|---|---|---|---|---|---|
| [0xdungki/smart-money-mirror](https://github.com/0xdungki/smart-money-mirror) | Node pipeline: Birdeye `/defi/token_trending`, `/defi/v2/tokens/new_listing`, `/trader/gainers-losers`, `/defi/v2/tokens/top_traders`; cross-references wallets across trending tokens and scores them | Yes (`owner`) | 0 | 2026-05-16 / JavaScript | Not specified | Excellent scoring/tiering reference (`alpha`/`smart`/`cross-token`/`profit-only`; token `hot`/`warm`/`cold`); 700 ms delay + retries; requires Birdeye key and paid call volume; no license. |
| [tigusigalpa/birdeye-go](https://github.com/tigusigalpa/birdeye-go) | Go SDK for Birdeye public API; prices/OHLCV, auth, typed errors, conservative retries, raw request escape hatch | No | 21 | 2026-10-03 / Go | MIT | Good implementation reference for API keys/retries; does not cover top-trader leaderboard. |
| [alexanderlmoran/copy-trades-bot](https://github.com/alexanderlmoran/copy-trades-bot) | Solana copy-trade prototype: Birdeye `/trader/gainers-losers` pagination + Helius RPC harvesting from Jupiter/Raydium/pump.fun; attributes traders from pre/post token balances; cheap/deep filters + copyability gates; HUD/executor | Yes | 0 | 2026-06-19 / Python | Not specified | Very reusable filter/attribution logic (see §4.5); prototype quality, no license; exchange/execution parts are out of scope for sourcing. |
| [vybenetwork/solana-wallet-pnl-api](https://github.com/vybenetwork/solana-wallet-pnl-api) → [canonical `/solana-trader-pnl-api`](https://github.com/vybenetwork/solana-trader-pnl-api) | Node/TS demo and API client for Vybe: `/v4/wallets/top-traders`, `/v4/tokens/{mint}/top-pnl-traders`, `/v4/wallets/{ownerAddress}/pnl`, `/v4/wallets/{ownerAddress}/pnl-ts`, `/v4/tokens/{mint}/top-holders`, `/v4/trades`, `/v4/programs/labeled-program-accounts`; base `https://api.vybenetwork.xyz` | Yes + related wallets | 199 | 2026-12-16 / TypeScript | No LICENSE file (not specified) | Official Vybe demo/query shapes; `VYBE_API_KEY` required and paid. Good “related wallets ranked by realized PnL” model; no license reuse. |
| [vybenetwork/solana-top-holders-api](https://github.com/vybenetwork/solana-top-holders-api) | Vybe top-holders demo: `/v4/tokens/{mint}/top-holders`, optional recent trades/top traders; holder concentration and labeled-entity rollups | Yes (holders/traders) | 197 | 2026-12-16 / TypeScript | No LICENSE file (not specified) | Useful holder-concentration/cohort metrics alongside PnL; same paid key dependency. |
| [DoradoDevs/solana-wallet-pnl-tracker](https://github.com/DoradoDevs/solana-wallet-pnl-tracker) | Helius transaction indexer; parses DEX swaps via pre/post token balance deltas across Jupiter/Raydium/Orca/PumpSwap/Pump.fun/Meteora; FIFO cost-basis PnL; price waterfall DexScreener→Jupiter→Birdeye; wallet classifier | Yes (given wallet; no discovery) | 1 | 2026-07-02 / TypeScript | MIT | Strong parser/classification structure: `BalanceDelta` maps `(mint, owner)`, `extractBalanceDeltas`, `identifySwap`, rule scores for `bot`, `sniper`, `fresh`, `exchange`, `farmer`, `wash_trader`, `whale`, `normal`; needs Helius + Postgres/Redis. |
| [solanatracker/data-api-sdk](https://github.com/solanatracker/data-api-sdk) | Official TS SDK; base `https://data.solanatracker.io`, `x-api-key`; PnL v2 `/v2/pnl/leaderboard/kols`, `/v2/pnl/leaderboard/kols/period`, `/v2/pnl/leaderboard/top`, `/v2/pnl/tokens/{token}/traders`, `/v2/pnl/tokens/{token}/first-buyers`, `/v2/pnl/wallets/{wallet}...` | Yes + identity labels | 22 | 2026-12-13 / TypeScript | No LICENSE file (404) | Best-documented paid Solana leaderboard SDK found; rich filters (`minTrades`, `minWinRate`, `minRoi`, `minInvested`, `minDays`, `maxSingleTokenPct`, `pnlMode`), cursor iterators, queue state `queued`. Paid API; no license file. |
| [CabalSpy/cabalspy-js](https://github.com/CabalSpy/cabalspy-js) | Official TS SDK for CabalSpy API; base `https://api.cabalspy.xyz/v1`; `GET /v1/wallets`, `/v1/wallets/leaderboard`, `/v1/wallets/tracker`, `/v1/wallets/holdings`, `/v1/wallet/pnl_calendar`, `/v1/wallets/connections`, `/v1/wallets/batch` | Yes + KOL/smart/whale labels | 1 | 2026-12-15 / TypeScript | MIT | Clean typed client and chain wallet-type guards (`solana`/`base`/`bnb`/`eth`/`rh`/`elysium`); demo key is delayed (15 min, 20 req/day); free key 1,000 req/month; paid/x402. **Caveat from source types: `realized_pnl` is net flow `total_sell - total_buy`, not strict realized PnL.** |
| [lings-coding/hyperliquid-leaderboard](https://github.com/lings-coding/hyperliquid-leaderboard) | NestJS cache service polled `https://stats-data.hyperliquid.xyz/Mainnet/leaderboard` every 5 min; `POST /leaderboard` filters/sorts/paginates over `ethAddress`, `accountValue`, `windowPerformances`, `displayName` | Yes | 2 | 2025-07-09 / TypeScript | No LICENSE file | Clean TS `Leaderboard` interface (`windowPerformances` tuple array) and cache-batch pattern; 40 MB payload per sync; stale, no license. |
| [Chamanrajragu/purffle-copybot](https://github.com/Chamanrajragu/purffle-copybot) | Python copy bot: fetches Hyperliquid leaderboard every 6 h, filters elites, polls `POST https://api.hyperliquid.xyz/info` `{"type":"clearinghouseState","user":wallet}`, aggregates consensus long signals, paper-trades Binance spot | Yes | 10 | 2026-11-28 / Python | MIT (LICENSE present) | Concrete filters: all-time ROI ≥100%, monthly ROI ≥10%, weekly ROI ≥2%, monthly volume ≥$100k, account value ≥$100k, top 5 traders, ≥2 elites agreeing; risk caps/backtests. README says no proven edge; venue mismatch (Hyperliquid signals → Binance spot paper trades). |
| [Beltran12138/evidence-deflator](https://github.com/Beltran12138/evidence-deflator) | Statistical gate for Hyperliquid wallets: weekly returns from public data, scored after adjusting for picking from ~47,000 wallets; hosted API `https://api.evidencedeflator.com/api/wallet?a=0x...&picked_from=47000` | Input wallet; rescores leaderboards | 3 | 2026-12-17 / Python | MIT | Important caution against best-of-N leaderboard selection bias; use as a post-filter/quality gate, not a data source. Hosted API is an external dependency. |
| [edycutjong/NansenHyperliquid](https://github.com/edycutjong/NansenHyperliquid) | TS daemon/dashboard over Nansen API: `POST https://api.nansen.ai/api/v1/perp-leaderboard`, `/profiler/perp-positions`, `/profiler/perp-trades`; `NANSEN_API_KEY`; dashboard/alerts | Yes | 0 | 2026-08-15 / TypeScript | No LICENSE file (README claims MIT) | Good Nansen request/response shapes and polling/cache layout; paid API; no license file; low activity. |
| [NoteWarlordDesignate/Hyperliquid-Perps-Copy-Trader](https://github.com/NoteWarlordDesignate/Hyperliquid-Perps-Copy-Trader) | Marketing README for a “free 7 days key” copy-trading release; claims leaderboard tracking, risk caps, low-latency mirroring | Claims yes | 94 | 2026-12-17 / No language detected | Not specified | High star count does not imply auditable source; release-download binary/key funnel; do not treat as a trusted library. |
| [dexorynlabs/Hyperliquid-copy-trading-bot](https://github.com/dexorynlabs/Hyperliquid-copy-trading-bot) | Marketing-style copy-trading/whale-alert repo | Claims yes | 4 | 2026-06-05 / Python | Not specified | Same low-trust pattern as above; not recommended without source review. |
| [lunarresearcher/copy](https://github.com/lunarresearcher/copy) | CLI copy-trading terminal for Robinhood Chain: token discovery, ranked profitable-wallet hunters, flow walls, paper positions, native queue | Yes | 86 | 2026-09-09 / JavaScript | MIT | Adjacent chain (Robinhood Chain, not major DEX coverage); useful terminal/ranking UX, not a leaderboard data source. |

### 3.3 DeBank, DEXTools, Nansen, Arkham, and Dune

| Repo / URL | What it does + endpoint/parser | Wallet? | Stars | Last commit / Language | License | Reuse / cautions |
|---|---|---|---|---|---|---|
| [LuKks/debank-re](https://github.com/LuKks/debank-re) | Reverse-engineered DeBank web API client; base `https://api.debank.com`; reimplements browser signature headers (`x-api-nonce`, `x-api-sign`, `x-api-ts`, `x-api-ver: v2`) and calls `/user`, `/asset/net_curve_24h`, `/asset/total_net_curve` | Yes (given address) | 19 | 2025-12-22 / JavaScript | MIT | Useful only for DeBank enrichment; reverse-engineered signing can break without notice; ToS/legal review needed; no leaderboard. |
| [nichsedge/debank-scraper](https://github.com/nichsedge/debank-scraper) | Async Playwright scraper for `https://debank.com/profile/{addr}` with MCP server; outputs portfolio tokens/protocols/net worth JSON | Yes (given address) | 0 | 2026-09-14 / Python | MIT | DOM-scraping fragility; requires Chromium; no discovery/leaderboard. |
| [robertruben98/debank-py](https://github.com/robertruben98/debank-py) | Typed sync/async client for DeBank Cloud Pro; base `https://pro-openapi.debank.com`; header `AccessKey`; `/v1/user/total_balance`, `/v1/user/chain_balance`, token/protocol/history lists | Yes (given address) | 0 | 2026-06-22 / Python | MIT | Clean official paid-enrichment client; no ranking endpoint; requires paid AccessKey. |
| [null-routed/debank-hash-sign-v2](https://github.com/null-routed/debank-hash-sign-v2) | JS/Go implementation of DeBank frontend API signature (`v2`) | N/A | 7 | 2024-03-30 / Go+JS | Not specified | Low-level reverse-engineering helper; stale, no license, legal/ToS risk. |
| [alb2001/dextools-python](https://github.com/alb2001/dextools-python) | Sync/async wrapper for official DEXTools API v1/v2; base `https://api.dextools.io/v2` or `http://public-api.dextools.io/{plan}/v2`; methods pair/token/pool and `/ranking/{chain}/hotpools|gainers|losers` | No | 56 | 2025-01-12 / Python | MIT | Requires API key + plan (default `partner`); no wallet top-trader method in wrapper. Third-party indexes list `GET /maker/top/{chain}/{pair}`; verify primary docs/plan (direct vendor page was unavailable). |
| [Androz2091/dextools-scraper](https://github.com/Androz2091/dextools-scraper) | README-only placeholder | No | 1 | 2023-09-23 / — | Not specified | Not usable. |
| [ammieypelesydjeq/dextools-pair-data-scraper](https://github.com/ammieypelesydjeq/dextools-pair-data-scraper) | README-only placeholder | No | 0 | 2025-12-19 / — | Not specified | Not usable. |
| [nikking1/nansen-points-scraper](https://github.com/nikking1/nansen-points-scraper) | CLI exporting Nansen Points leaderboard from `https://app.nansen.ai/api/points-leaderboard/api` with `user_id`; CSV columns `points, evm_address, solana_address, rank, tier, is_eligible` | Yes (EVM+Solana addresses) | 1 | 2025-10-07 / Python | Not specified | Not trading-performance data; internal endpoint, pagination/429 retry, requires Nansen account `user_id`; no license. |
| [Kelp1e/arkham-scraper](https://github.com/Kelp1e/arkham-scraper) | Python scraper; logs in through Google Identity Toolkit `verifyPassword` to get an `idToken`, then calls `https://api.arkhamintelligence.com/important_entities`, `/intelligence/search?query=`, `/intelligence/address/{address}?chain=`; SQLAlchemy address models | Entity/address labels | 0 | 2023-07-31 / Python | Not specified | Not a trader leaderboard; uses password login/private API; stale, ToS/credential risk. |
| [kaustubh-web3/dex-trader-behavior-analytics](https://github.com/kaustubh-web3/dex-trader-behavior-analytics) | SQL/Dune project with `sql/02_top_dex_traders.sql`, trajectory segmentation, whale/retail analysis; Dune dashboard linked in README | Yes (Dune result wallets) | 0 | 2026-08-10 / SQL | Not specified | Useful Dune SQL patterns (`dex.trades` grouped by wallet, frequency/volume segments); messy nested folders; no license. |
| [duneanalytics/spellbook](https://github.com/duneanalytics/spellbook) | DuneSQL data models for decoded tables, including `dex.trades`; not a leaderboard tool | N/A (models) | 1.5k | 2026-12-16 / SQL+Python | Not identified | Reference for Dune table schemas/columns; not a source module. |

### 3.4 Solana smart-money and additional trackers

| Repo / URL | What it does + endpoint/parser | Wallet? | Stars | Last commit / Language | License | Reuse / cautions |
|---|---|---|---|---|---|---|
| [forgottenpeak/soulwinners](https://github.com/forgottenpeak/soulwinners) | Solana smart-money tracker with discovery, wallet tiers, Telegram alerts/leaderboards; uses Helius key rotation and DexScreener/Pump.fun data; BES score = `(avg ROI per trade * win rate * trade frequency) / avg buy size` | Yes | 2 | 2026-03-18 / Python | MIT | Useful scoring fields (`roi_pct`, `profit_token_ratio`, `trade_frequency`, `median_hold_time`, `priority_score`, `tier`); repo has rough edges/duplicate deployment docs; not a clean library. |
| [AtlasOnchain/Atlas](https://github.com/AtlasOnchain/Atlas) | Curated-wallet smart-money tracker; Helius `/v0/addresses/{address}/transactions?api-key=...&limit=...`, Jupiter price API; Claude agent emits `SmartMoneyAlert` objects with origin/propagation/distribution scoring | Yes (curated set) | 37 | 2026-05-21 / TypeScript | README claims MIT; **no LICENSE file** | Good typed alert schema and sector inference; not discovery/leaderboard, requires Helius + Anthropic. |
| [ykky0/Smart_Money_Tracker](https://github.com/ykky0/Smart_Money_Tracker) | TypeScript monitor for configured `SMART_MONEY_ADDRESSES` via Solana gRPC/RPC | Given addresses | 3 | 2025-02-07 / TypeScript | Not specified | Not a discovery source; low activity; no license. |
| [0xSardius/solenrich](https://github.com/0xSardius/solenrich) | Paid x402/MCP “onchain intelligence” API; deterministic verdicts; upstream clients for Helius/Birdeye/DexScreener/Jupiter/Meteora/Raydium and perps venues | Yes | 3 | 2026-12-17 / TypeScript | Not specified | Paid API/x402, not free scraping; no license; useful schema list only. |
| [Coin-Market-Man/hypertracker-skills](https://github.com/Coin-Market-Man/hypertracker-skills) | AI skill files for HyperTracker API: cohort analytics, order flow, liquidation risk, Hyperliquid leaderboard data | Yes (API output) | 9 | 2026-11-16 / Python | Not specified | Skill/docs wrapper around a hosted API; not standalone. |

---

## 4. Concrete patterns to reuse in the TypeScript sourcing module

### 4.1 Add a leaderboard port beside the existing source ports

The current engine has `PoolSource`, `PoolTradeSource`, `WalletFlowSource`, `WalletTxSource`, and `Page<T>` in `src/sources/ports.ts`. Leaderboards are **provider snapshots**, not observed trades, so model them separately rather than forcing them into `TradeTick`/`TradeRecord`.

```ts
export type RankingWindow = "1d" | "7d" | "30d" | "90d" | "all";

export type LeaderboardSourceId =
  | "geckoterminal-pools"
  | "gmgn-web"
  | "gmgn-openapi"
  | "birdeye"
  | "solanatracker"
  | "vybe"
  | "cabalspy"
  | "nansen"
  | "hyperliquid"
  | "dune"
  | "dexscreener-web";

export interface WalletRankingEntry {
  network: Network;
  venue?: "hyperliquid" | "robinhood-chain"; // keep non-NETWORKS venues explicit
  address: Address;
  source: LeaderboardSourceId;
  window: RankingWindow;
  observedAt: number;      // Unix seconds of fetch/snapshot
  rank: number | null;
  tags: string[];
  metrics: {
    pnlUsd?: number;       // provider's total PnL (semantics differ by source)
    realizedPnlUsd?: number;
    unrealizedPnlUsd?: number;
    netFlowUsd?: number;   // e.g. CabalSpy realized_pnl = sell - buy
    roi?: number;          // fraction, 0.10 = 10%
    winRate?: number;      // fraction, 0..1
    volumeUsd?: number;
    trades?: number;
    avgHoldSeconds?: number;
    avgTradeUsd?: number;
    accountValueUsd?: number;
    distinctTokens?: number;
  };
  provenance: string;      // endpoint/query id + methodology version
  raw: unknown;            // or raw hash + raw JSON column
}

export interface WalletLeaderboardSource {
  readonly id: LeaderboardSourceId;
  fetch(req: {
    network: Network;
    window?: RankingWindow;
    token?: Address;
    limit?: number;
    cursor?: string | null;
  }): Promise<Page<WalletRankingEntry>>;
}
```

Design rules:

- **Do not merge metric semantics blindly.** `Birdeye.totalPnl`, `Hyperliquid.windowPerformances.pnl`, `SolanaTracker.traders[].realized`, `CabalSpy.realized_pnl` (actually net flow), and your own reconstructed PnL are different quantities. Store them per source/window and expose a `metricSemantics` or `provenance` field.
- **Keep snapshots immutable per fetch.** Use a `leaderboard_snapshots(id, source, network, window, fetched_at, endpoint, raw_json)` table plus normalized `leaderboard_entries(snapshot_id, address, rank, metrics_json)`. A "current leaderboard" is then a view over the latest snapshot per source/window. This avoids overwriting old rankings and lets you measure rank persistence.
- **Deduplicate candidates by `(network,address)` only at the candidate-merge step**, preserving `sources[]`, per-source ranks, and `observedAt`. Never sum PnL/volume across providers for the same wallet.
- **Hyperliquid needs a venue dimension.** Its leaderboard addresses are `0x...` EVM-format, but the venue is a perps DEX, not one of the project's `NETWORKS` EVM chains. Do not label it `eth` or `arbitrum` without explicit mapping.
- **Missing data is `null`, not `0`.** `winRate`, `avgHoldSeconds`, and `roi` are absent on many endpoints; treating absence as zero would drop legitimate wallets and make the scorer optimize for provider completeness.

### 4.2 Provider adapter shapes and normalization mappings

| Source | Fetch shape | Normalize to `WalletRankingEntry` | Important caveat |
|---|---|---|---|
| **Hyperliquid** | `GET https://stats-data.hyperliquid.xyz/Mainnet/leaderboard` → `{ leaderboardRows: [{ ethAddress, accountValue, windowPerformances: [[name,{pnl,roi,vlm}], ...], prize, displayName }] }`; then `POST https://api.hyperliquid.xyz/info` `{type:"clearinghouseState", user}` | Map tuple array to `Record<"day"\|"week"\|"month"\|"allTime",{pnlUsd,roi,volumeUsd}>`; `accountValue` string → number only after retaining raw string; `window` selects one performance entry | ~39.8 MB payload; cache for minutes/hours; `displayName` may be null; avoid per-wallet position calls until after ranking filter |
| **Birdeye** | `/defi/v2/tokens/top_traders?address=<mint>&time_frame=24h&sort_by=volume&limit=10` → `items[]` with `owner, trade, tradeBuy, tradeSell, volumeUsd, totalPnl, realizedPnl, unrealizedPnl`; `/trader/gainers-losers?type=today&sort_by=PnL` → `items[]` with `address, pnl, volume, trade_count` | `owner/address` → `address`; `totalPnl` → `pnlUsd`; split realized/unrealized; `trade` → `trades`; `volumeUsd` → `volumeUsd` | Require API key and paid qualification; 50+ calls per cross-token refresh; rate-limit with ≥700 ms spacing |
| **GMGN web** | `/defi/quotation/v1/rank/{chain}/wallets/7d?tag={tag}&orderby={pnl_7d\|pnl_30d\|pnl_1d\|open_count}&direction=desc` → wallet array; `walletNew`, `wallet_stat`, holdings | `wallet_address`/`address` → `address`; preserve `tags`, `wallet_tag`, period PnL fields; `chain` slugs `sol/eth/bsc/base/blast/arb` map to `Network` | Cookie/session/Cloudflare dependency; unofficial; do not ship as default; treat 401/403/429 as provider failures, not empty results |
| **GMGN official** | `gmgn-cli` portfolio/profits/track/score commands; API key in config | Use JSON output of CLI; map wallet stats/period fields; no scraping | Paid plan leaky bucket; IPv4 only; key never in chat/args |
| **SolanaTracker PnL v2** | `/v2/pnl/leaderboard/kols`, `/v2/pnl/leaderboard/top`, `/v2/pnl/tokens/{token}/traders`, `/v2/pnl/wallets/{wallet}` → `{ traders, pagination }`; traders include `wallet`, identity labels, period metrics | `wallet` → `address`; identity `tags` (`kol`, `sns`, `bot`, etc.); separate realized/unrealized; preserve cursor string unchanged | Paid key; `queued` state means indexing is not ready; no license file in SDK |
| **Vybe** | `/v4/wallets/top-traders`, `/v4/tokens/{mint}/top-pnl-traders`, `/v4/wallets/{owner}/pnl`, `/v4/wallets/{owner}/pnl-ts`, `/v4/tokens/{mint}/top-holders` | Use related-wallet rows for discovery; retain resolution/window params; map PnL fields | Paid `VYBE_API_KEY`; example repos unlicensed; response types in repo docs |
| **CabalSpy** | `/v1/wallets/leaderboard` (wallet types `kol/smart/whale`, chains `solana/base/bnb/eth/rh/elysium`), `/v1/wallets/tracker`, `/v1/wallets`, pagination cursor | `wallet_address`, `profile.{name,twitter,telegram,type}`, `period_stats.{volume_usd,realized_pnl,...}`, `win_count/loss_count`, `avg_hold_time_minutes` | `realized_pnl` is net flow per SDK docs/types; demo key delayed 15 min and 20 req/day; free key 1,000 req/month |
| **Dune** | `GET /api/v1/query/{query_id}/results` or `dune query run <id> --param ... -o json`; e.g. `dex.trades` grouped by `taker`/`tx_from`/trader address | Map query columns directly (`wallet`, `chains`, `realized_pnl_usd`, `win_rate`, `trades`, `tokens_traded`, `capital_deployed_usd`, `roi`, `best_token`) | API key + credits; query IDs/columns can be edited by owners; pin/fork your own query for stability |
| **GeckoTerminal** | `/networks/{network}/pools/{pool}/trades` → `items[]` with `tx_from_address`, `tx_hash`, `kind`, token amounts, `volume_in_usd` | Aggregate locally by `tx_from_address`: trade count, buy/sell count, volume, distinct pools/tokens; write via existing `recordPoolTrade` pattern | No leaderboard; ~30 calls/min; keep per-pool failure isolation (already done in `DiscoverStage`) |

### 4.3 Ranking and scoring that survives real data

- **Multi-window persistence**: prefer wallets profitable or active across multiple windows (`7d`, `30d`, `allTime`) over a single-day spike. Hyperliquid provides all four windows in one payload; Birdeye can be queried at multiple `time_frame`s; Dune can compute 7d/30d/lifetime columns in one query.
- **Multi-source/multi-token consensus**: `0xdungki/smart-money-mirror`’s best idea is not the exact weights, but indexing wallets across multiple trending tokens and tracking `tokenCount`. Treat the weights as a transparent heuristic and keep a **baseline rank** (volume/PnL) beside any composite score.
- **Selection-bias guard**: for large leaderboards (Hyperliquid ~47k candidates), require minimum history/trades and evaluate whether a wallet’s edge survives multiplicity correction or out-of-sample windows. `evidence-deflator` is a direct reminder that top-all-time-PnL wallets can fail after adjusting for how many wallets were screened.
- **Copyability gates** (adapt from `alexanderlmoran/copy-trades-bot`; keep configurable in a single config object):
  - trades in window: min 20, max 500 (reject one-shot and HFT/MEV);
  - win rate ≥ 0.55, PnL ≥ $500 (or source-specific threshold);
  - average trade size: min $50, max $5,000 (dust vs. whale/MM);
  - average hold time ≥ 120 s (hard floor 60 s), max hold 24 h for copy horizons;
  - trades per hour ≤ 50; minimum 3 round trips and 5 unique mints;
  - sell ratio ≥ 0.20; minimum round-trip mints ≥ 3; symmetry/spam guard (`buys ≈ sells` and identical amounts);
  - maximum signal age (e.g., 8 s) for live copy execution, separate from ranking filters.
- **Bounded composite score** (avoid unbounded PnL domination):
  - normalize `pnlUsd` with a signed log/clamp, add bounded `roi`, `winRate`, breadth, and persistence bonuses;
  - penalize `tradesPerHour` extremes and missing data, not just low PnL;
  - expose component scores in stored output for debugging, rather than one opaque number.
- **Provider-specific identity**: use Solana `owner`/wallet from leaderboard APIs, and verify with `feePayer` only when attributing raw transactions. `copy-trades-bot` shows why: relayers/aggregators pay fees without owning the traded token delta.

### 4.4 Solana trade attribution and PnL reconstruction

If a leaderboard API is unavailable or you need to verify a provider’s claims:

1. **Attribution**: start from transaction signer/fee-payer; compute per-`(owner, mint)` SPL balance deltas from `preTokenBalances`/`postTokenBalances`; require signer to own a non-quote delta; reject relayers with no token delta; for multi-hop wallets choose the largest absolute non-quote delta. (`alexanderlmoran/copy-trades-bot`, `DoradoDevs`.)
2. **Swap identification**: one token decreased and another increased, preferring SOL/quote side; use raw base-unit strings/BigInt (`DoradoDevs` keeps raw strings/`BigInt` to avoid `u64` overflow).
3. **Cost basis**: FIFO lot accounting per mint, realized vs. unrealized separated (`DoradoDevs`); store provider PnL separately from reconstructed PnL.
4. **Price fallback**: DexScreener → Jupiter → Birdeye, cached, with source recorded (`DoradoDevs`).
5. **Classification**: rule scores with confidence for `bot`, `sniper`, `fresh`, `exchange`, `farmer`, `wash_trader`, `whale`, `normal`; threshold minimum confidence before emitting a label (`DoradoDevs`). Blend with your existing behavioural evidence rather than trusting provider tags (`smart`, `kol`, `sniper`).

### 4.5 Operational safeguards

- **Rate-limit per source**, not globally: shared token-bucket keyed by `LeaderboardSourceId`; respect provider-specific intervals (Birdeye ≥700 ms in the reference pipeline; GeckoTerminal ~30/min; GMGN plan buckets; Hyperliquid big payload).
- **Retry only retryable failures**: 429/5xx with jittered backoff; do not retry GMGN `403 PLAN_UPGRADE_REQUIRED` or dead 404 endpoints (`io.dexscreener.com/...` is explicitly dead in `dexscraper`).
- **No credential/SSRF footguns**: never expose a generic URL proxy like `solscope`’s `/proxy?target=`; never store cookies/session state in git (as `GMGNScraper` does); never implement password-login scrapers like `Kelp1e/arkham-scraper` in a service account.
- **License gate before copy**: record license and provenance per adapter; only reuse code from MIT/Apache-2.0 repos, and write original adapters from API/interface facts for unlicensed/proprietary projects. `kol-quest` is not open-source despite being public on GitHub.
- **Cache leaderboard snapshots** and separate raw JSON from normalized rows; keep `endpoint`, `window`, `fetchedAt`, `queryId/version`, and `source` in every row so a ranking can be reproduced or invalidated.

---

## 5. Agent skills found (`npx skills find`, read-only)

`npx skills find` worked; no skill was installed. Install counts are as shown by the CLI on 2026-12-17 and will drift.

| Query | Relevant skill(s) | Installs | URL / notes |
|---|---|---|---|
| `dexscreener` | `agiprolabs/claude-trading-skills@dexscreener-api` | 606 | https://skills.sh/agiprolabs/claude-trading-skills/dexscreener-api |
| | `kukapay/crypto-skills@meme-scout` | 424 | https://skills.sh/kukapay/crypto-skills/meme-scout |
| | `holon-run/uxc@dexscreener-openapi-skill` | 10 | https://skills.sh/holon-run/uxc/dexscreener-openapi-skill |
| `gmgn` | `gmgnai/gmgn-skills@gmgn-market` | 21.6K | https://skills.sh/gmgnai/gmgn-skills/gmgn-market |
| | `gmgnai/gmgn-skills@gmgn-portfolio` | 21.2K | https://skills.sh/gmgnai/gmgn-skills/gmgn-portfolio |
| | `gmgnai/gmgn-skills@gmgn-track` | 20.8K | https://skills.sh/gmgnai/gmgn-skills/gmgn-track |
| | `gmgnai/gmgn-skills@gmgn-wallet-analysis` | 10.1K | https://skills.sh/gmgnai/gmgn-skills/gmgn-wallet-analysis |
| | `gmgnai/gmgn-skills@gmgn-wallet-score` | 6K | https://skills.sh/gmgnai/gmgn-skills/gmgn-wallet-score |
| `hyperliquid` | `starchild-ai-agent/official-skills@hyperliquid` | 8.7K | https://skills.sh/starchild-ai-agent/official-skills/hyperliquid |
| | `franalgaba/grimoire@grimoire-hyperliquid` | 1.1K | https://skills.sh/franalgaba/grimoire/grimoire-hyperliquid |
| | `himself65/finance-skills@hyperliquid-reader` | 681 | https://skills.sh/himself65/finance-skills/hyperliquid-reader |
| | `coinpilot-labs/skills@coinpilot-hyperliquid-copy-trade` | 30 | https://skills.sh/coinpilot-labs/skills/coinpilot-hyperliquid-copy-trade |
| `birdeye` | `agiprolabs/claude-trading-skills@birdeye-api` | 574 | https://skills.sh/agiprolabs/claude-trading-skills/birdeye-api |
| | `starchild-ai-agent/official-skills@birdeye` | 201 | https://skills.sh/starchild-ai-agent/official-skills/birdeye |
| | `sendaifun/skills@birdeye` | 87 | https://skills.sh/sendaifun/skills/birdeye |
| `debank` | `starchild-ai-agent/official-skills@debank` | 140 | https://skills.sh/starchild-ai-agent/official-skills/debank |
| | `termix-official/cryptoclaw@debank` | 12 | https://skills.sh/termix-official/cryptoclaw/debank |
| `nansen` | `nansen-ai/nansen-cli@nansen-smart-money-tracker` | 565 | https://skills.sh/nansen-ai/nansen-cli/nansen-smart-money-tracker |
| | `nansen-ai/nansen-cli@nansen-smart-money-alpha` | 492 | https://skills.sh/nansen-ai/nansen-cli/nansen-smart-money-alpha |
| | `nansen-ai/nansen-cli@nansen-web-searcher` | 670 | https://skills.sh/nansen-ai/nansen-cli/nansen-web-searcher |
| `dune` | `duneanalytics/skills@dune` | 1.2K | https://skills.sh/duneanalytics/skills/dune |
| | `cognitedata/dune-skills@dune-app-review` | 338 | https://skills.sh/cognitedata/dune-skills/dune-app-review |
| `arkham` | `agentic-reserve/blockint-skills@arkham-leading-crypto-analysis-tools` | 15 | https://skills.sh/agentic-reserve/blockint-skills/arkham-leading-crypto-analysis-tools |
| | `vyntral/arkham-intelligence-claude-skill@arkham-api` | 7 | https://skills.sh/vyntral/arkham-intelligence-claude-skill/arkham-api |
| `copy trading` | `agiprolabs/claude-trading-skills@copy-trading` | 569 | https://skills.sh/agiprolabs/claude-trading-skills/copy-trading |
| `dextools` | No relevant DEXTools skill found | — | CLI results were `devtools`-named unrelated skills |

Supporting skill repos inspected:

| Repo | Stars / last commit | License | Notes |
|---|---|---|---|
| [nansen-ai/nansen-cli](https://github.com/nansen-ai/nansen-cli) | 154 / 2026-12-10 | MIT | Official Nansen CLI + skills; `NANSEN_API_KEY`; `nansen research smart-money ...`, `nansen research profiler balance ...`, smart-money tracker skill. |
| [duneanalytics/skills](https://github.com/duneanalytics/skills) | 58 / 2026-11-30 | MIT | Official Dune CLI usage (`dune query run <id> --param ... -o json`), auth/key handling, credits, dashboards/alerts. |
| [agiprolabs/claude-trading-skills](https://github.com/agiprolabs/claude-trading-skills) | 649 / 2026-09-03 | MIT | Includes `dexscreener-api`, `birdeye-api`, `copy-trading` (plus whale-tracking references). Useful endpoint references; verify against current vendor docs. |
| [GMGNAI/gmgn-skills](https://github.com/GMGNAI/gmgn-skills) | 784 / 2026-12-16 | MIT | Official GMGN CLI/skills; paid OpenAPI key; public demo key read-only; no scraping. |
| [starchild-ai-agent/official-skills](https://github.com/starchild-ai-agent/official-skills) | 34 / 2026-12-15 | Not specified | Hyperliquid/Birdeye/DeBank skills; check license before reuse. |

---

## 6. Queries used

### GitHub search via `agent-reach github search <query> --limit N`

- `dex leaderboard scraper`
- `dexscreener scraper`
- `geckoterminal api`
- `gmgn bot`
- `birdeye api`
- `dextools scraper` (returned no usable results before rate limit)
- `debank api` (returned no usable results before rate limit)
- `arkham scraper`
- `nansen scraper`
- `solana smart money tracker`
- `hyperliquid leaderboard`
- `copy trading wallet discovery`
- `dune dex top traders`
- `wallet pnl tracker`
- `dextools`, `debank`, `gmgn api`, `gmgn wallet`, `dexscreener top traders`, `geckoterminal top traders` (hit GitHub rate limit mid-batch)

### Public GitHub REST search (`/search/repositories`, sorted by stars)

- `dextools scraper`
- `debank api`
- `birdeye top traders`
- `copy trading wallet discovery`
- `dune dex traders`
- `hyperliquid leaderboard`
- `solana smart money tracker`
- `nansen scraper OR arkham scraper`

### Web search queries

- `GitHub open source DexScreener GeckoTerminal GMGN Birdeye DEXTools leaderboard top traders scraper`
- `GitHub open source Solana smart money tracker Hyperliquid leaderboard scrapers DeBank Arkham Nansen wallet PnL tracker`
- `site:github.com DEXTools API scraper top traders wallets; site:github.com DeBank API wallet ranking Python TypeScript`
- `site:github.com Birdeye API top traders wallet leaderboard; site:github.com Dune Analytics query DEX top traders wallet`
- `DeBank leaderboard API endpoint GitHub; DEXTools top traders ranking API GitHub; Dune SQL query top DEX traders wallet leaderboard GitHub`
- `"DeBank" leaderboard API endpoint wallet ranking; "DEXTools" "/maker/top" API top traders endpoint` (providers rate-limited; no result)

### Direct Dune reads

- https://dune.com/queries/5457897 — Top DEX Traders Leaderboard
- https://dune.com/queries/3868764 — Leaderboard by trading volume (Base token)
- https://dune.com/alex_bip/smart-money-tracker — Smart Money Tracker dashboard (queries `8817411`, `8817293`)
- https://dune.com/onchain23/dex-trader-and-trading-behavior-analytics-dashboard — linked from `kaustubh-web3/dex-trader-behavior-analytics`

### Skills searches (`npx skills find <query>`)

`dexscreener`, `gmgn`, `hyperliquid`, `crypto wallet`, `birdeye`, `dextools`, `debank`, `arkham`, `nansen`, `dune`, `smart money`, `copy trading`.

---

## 7. Unavailable, 404, and excluded

| URL / repo | Status | Why excluded / note |
|---|---|---|
| `https://github.com/winterchill-trading/hl-leaderboard` | 404 | Appeared in web search with “leader statistics collector”; gone now. |
| `https://github.com/bellanger1916332/Hyperliquid-Leaderboard-Analytics` | 404 | Appeared in web search; gone now. |
| `https://github.com/PrafullJ0shi/herd-of-top-traders` | 404 | Appeared in web search; gone now. |
| `https://github.com/bliixtrade/smart-money-tracker` | 404 | Appeared in GitHub search; gone now. |
| `https://github.com/Debank-Api/debank-api-portfolio` | 404 | Appeared in web search; not reachable on 2026-12-17. |
| `https://github.com/bigidulka/dex-client-debank` | 404 | Appeared in web search; not reachable on 2026-12-17. |
| `https://github.com/nirholas/scrape-kolscan-wallets` | 200 → redirects to `nirholas/kol-quest` | Same proprietary repo; no separate KolScan scraper. |
| `https://github.com/jasoncma/copylens-hyperx` | 200, empty tarball | No files visible via codeload; omitted. |
| `https://github.com/Androz2091/dextools-scraper` | 200, README only | Placeholder; no usable scraper. |
| `https://github.com/ammieypelesydjeq/dextools-pair-data-scraper` | 200, README only | Placeholder; no usable scraper. |

---

## 8. Recommended sourcing order for this project

1. **Hyperliquid keyless adapter** — highest signal-to-effort for perps copy discovery: fetch leaderboard once, normalize `windowPerformances`, apply persistence/copyability/selection-bias gates, then fetch `clearinghouseState` only for shortlisted wallets.
2. **Existing GeckoTerminal pool-trade discovery** — already keyless and matches this repo’s architecture; keep it as the generic EVM/Solana spot-DEX baseline and add cross-pool aggregation by `tx_from_address`.
3. **Official keyed adapters (feature-flagged)** — Birdeye (token trending + top traders + gainers/losers), SolanaTracker PnL v2 (KOL/top leaderboards), Vybe (top traders/related wallets), CabalSpy (wallets/leaderboard/tracker), Nansen (perp leaderboard), GMGN OpenAPI. Each behind one `WalletLeaderboardSource` implementation and explicit env key.
4. **GMGN unofficial web adapter only as opt-in research** — richest free address data, but treat as unstable/ToS-sensitive; no browser sessions in server; bounded concurrency/cache; isolate failures.
5. **Dune as batch verification** — fork/pin query IDs for reproducible SQL; use to cross-check provider PnL and to build offline candidate sets, not real-time polling.
6. **Avoid as primary sources** — DexScreener DOM/log scraping, DeBank reverse signing, Arkham password-login scraping, DEXTools README-only scrapers, unlicensed/proprietary repos, and high-star binary/key-funnel copy bots.
