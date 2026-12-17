# Public web / search-indexed sources for DEX trader leaderboards

Scope: find public, search-engine-indexed leaderboards/rankings that publish wallet addresses with historical trading performance (DEX spot and perp DEX), usable as candidate-wallet discovery sources.

Verification date: **2026-12-17**. All URLs below were probed live with `curl` and/or `web_search` in this session. Every row is marked with what was actually observed:
- **live-verified**: HTTP response inspected in this session (status/content shown).
- **search-indexed**: page content observed through search-engine snippets/reader; direct curl was blocked (Cloudflare/403) or JS-only.
- **unverified/blocked**: listed for completeness, could not confirm content or login state.

No login was used anywhere. No file outside this report was modified.

---

## 1. Comparison table (highest-signal sources first)

| # | Source | Exact public URL / query pattern | Ranking exists | Fields exposed | Period | Address public w/o login | API / access | Parse approach | Confidence / limits |
|---|--------|----------------------------------|----------------|----------------|--------|--------------------------|--------------|----------------|---------------------|
| 1 | **Hyperliquid official stats** | `https://stats-data.hyperliquid.xyz/Mainnet/leaderboard` (file); UI `https://app.hyperliquid.xyz/leaderboard` | Yes, top perp accounts | `ethAddress`, `accountValue`, `windowPerformances[day/week/month/allTime]{pnl, roi, vlm}`, `displayName` | day, week, month, allTime | **Yes** (file public, HTTP 200, ~39.8 MB JSON, `leaderboardRows` array) | Public static JSON, no auth, no documented rate limit | Direct JSON GET/download; parse `leaderboardRows` | **live-verified**. Best single keyless source. 40 MB file: stream/range or cache. Only Hyperliquid perps, EVM addresses. |
| 2 | **Binance Web3 Leaderboard** | API: `https://web3.binance.com/bapi/defi/v1/public/wallet-direct/market/leaderboard/query/ai?chainId=CT_501&period=30d&tag=ALL&sortBy=0&orderBy=0&pageNo=0&pageSize=20`; UI `https://web3.binance.com/en/leaderboard?chain=bsc&timeframe=30d` | Yes, on-chain "smart money" wallet leaderboard | `address`, `addressLabel`, `addressTwitterUrl`, `tags` (KOL/…), `balance`, `realizedPnl`, `realizedPnlPercent`, `dailyPNL[]`, `winRate`, `totalVolume`, `buyVolume`, `sellVolume`, `totalTxCnt`, `totalTradedTokens`, `tokenDistribution`, `topEarningTokens[]`, `lastActivity` | 7d / 30d / 90d | **Yes** | Public REST API, **no auth** (observed HTTP 200 JSON `code:000000`). UI page returned 202/0 to curl (bot challenge) but API works. | Direct JSON API; params `chainId` (`56` BSC, `CT_501` Solana, `8453` Base, `1` ETH), `period`, `tag` (ALL/KOL/MPC), `sortBy` (0 PnL, 20 WinRate, 30 Volume, 50 TradeCount, 60 Recent, 70 ProfitRate, 80 TokenCount), `orderBy`, `pageNo` (0-based), `pageSize` (max 20) | **live-verified** (response sampled with real addresses). Pagination cap 20/page — many calls for deep lists. Official skill docs: `github.com/binance/binance-skills-hub/blob/main/skills/binance-web3/binance-leaderboard`. |
| 3 | **OKX Wallet Smart Money Leaderboard** | UI: `https://web3.okx.com/copy-trade/leaderboard/solana` (also `/copy-trade/leaderboard`); docs: `https://web3.okx.com/onchainos/dev-docs/market/market-signal-leaderboard-list` | Yes, smart money per chain (All/Sniper/DEV/Fresh/Pump/Influencers tabs) | Address, `7D PnL`, `7D profit rate`, `7D win rate`, avg buy, top earning tokens, volume, transactions, trend | 7D (other timeframes via `timeFrame` param) | **Yes** — SSR HTML contained ~79 Solana wallet-like addresses and embedded `rankingInfos` JSON (`addressAlias`, `avgBuySize`, …) | Page is public HTML. API `https://web3.okx.com/api/v6/dex/market/leaderboard/list?chainIndex=501&timeFrame=1&sortBy=1` returned **HTTP 402 x402 PAYMENT_REQUIRED** (200 units USDG/USDT0 on X Layer) | HTML scrape/embedded JSON (`rankingInfos`); API requires x402 payment | **live-verified** (200, 209 KB HTML, fields present; API 402 observed). Page structure may change; check ToS. |
| 4 | **Arkham DEX Leaderboard** | `https://arkm.com/dex/leaderboard` (301 from `https://intel.arkm.com/dex/leaderboard`) | Yes, "Top Traders Best to Copy" | Trader address, Realized P&L, Bought, Sold, Buys, Sells, W/L, Avg Hold, Top Tokens | 1D (window selector) | **Likely yes** — search-indexed table; direct curl got Cloudflare 403 | Website UI only for DEX leaderboard; Arkham API (`https://arkm.com/api/docs`, x402/credits) has `/polymarket/leaderboard` and token leaderboards, paid per call | Browser/CF-bypass scrape of HTML/embedded JSON; or paid API | URL redirect **live-verified**, page content **search-indexed**, curl **blocked (403)**. Login state unverified. High-value if browser automation is acceptable. |
| 5 | **Thrive.fi leaderboards** | `https://thrive.fi/leaderboards`; per platform: `/leaderboards/hyperliquid`, `/leaderboards/photon`, `/leaderboards/gmgn`, `/leaderboards/bloom` | Yes, top on-chain wallets by PnL across trading platforms | Wallet address, PnL, ROI, Volume, Win rate, Trades, Account value (Hyperliquid board) | 7D etc. (board-dependent) | **Yes** — public SSR HTML; Hyperliquid page had 738 distinct EVM addresses, Photon page 255 Solana addresses | No public API found; pages are static SSR HTML | HTML table scrape | **live-verified** (HTTP 200, addresses and fields in HTML). Aggregator; "4 boards live, 5 on the way"; free to read (sign-in links exist but data is in HTML). Good proxy for Photon/GMGN/Bloom platform leaderboards. |
| 6 | **Solana Tracker** | UI: `https://www.solanatracker.io/leaderboard`, `/leaderboard/pnl`, `/leaderboard/photon`, `/leaderboard/axiom`, `/leaderboard/gmgn`, `/leaderboard/bloom`, `/leaderboard/fomo`, `/leaderboard/kolscan`, `/leaderboard/pumpfun`, `/leaderboard/terminal`; API: `GET https://data.solanatracker.io/v2/pnl/leaderboard/top` | Yes, top Solana traders + per-platform + KOL boards | Wallet, PnL (realized/unrealized/total), ROI, volume, win rate, trades, top tokens, tags | 1d / 7d / 30d / 90d | **Yes** (SSR pages: 25 Solana addresses in `/leaderboard/pnl` sample) | Public pages; API requires `x-api-key` (free tier/pricing at `docs.solanatracker.io/pricing`) | HTML scrape for pages; JSON API with key (`GET /v2/pnl/leaderboard/top`, params in `docs.solanatracker.io/data-api/pnl-v2/leaderboard/solana-traders-leaderboard`) | **live-verified** (pages 200, addresses/fields found; API docs confirm key + endpoint). API returns top ~500k wallets/period per docs. |
| 7 | **Orderly Network (perp DEX)** | API: `POST https://api.orderly.org/v1/public/query` body `{"type":"topAddresses","symbol":"PERP_BTC_USDC","sort_by":"pnl_7d","limit":50}`; UI `https://orderly-dashboard.orderly.network/leaderboard` | Yes, address leaderboard | `address`, `broker_id`, `total_notional`, `pnl_24h/7d/30d`, `volume_24h/7d/30d`, `trade_count_24h`, `win_rate_24h/7d/30d`, `avg_trade_size`, `position_count`, `last_updated_time` | 24h / 7d / 30d | **Yes** | **Public API, zero auth**, 30-min cache, `limit` 1–200, cursor pagination; separate rate-limit pool (check `{"type":"rateLimitStatus"}`) | Direct JSON POST | **live-verified** (200 + real addresses). Perps only. Docs: `orderly.network/docs/build-on-omnichain/public-info-api/platform/top-addresses`. |
| 8 | **DexTrading.com** | `https://dextrading.com/top-traders`; `https://dextrading.com/trending-traders` | Yes, "Top traders" / "Trending traders" | Wallet, PnL, ROI, win rate, volume, trades, median hold, styles; multiple chains/Solana | 7D / 30D / 24h | **Yes** — SSR HTML had 32 EVM + 242 Solana addresses and field strings | No public API found | HTML scrape (SSR data in HTML) | **live-verified** (200, 642 KB, addresses + fields in HTML). Smaller site; check ToS/robots. |
| 9 | **Cielo Finance** | UI: `https://app.cielo.finance/wallet-discovery`; docs `https://docs.cielo.finance/wallet-tracking/discovery/wallet-discovery` | Yes, Wallet Discovery ranked by realized PnL + public lists | Wallet, PnL/ROI/median ROI (1d/7d/30d), win rate, trades/swaps, volume, avg buy, hold time, tags, platform (Axiom/GMGN/Photon/Fomo/Pump/…), chain | 1h / 6h / 1d / 7d / 30d | **App requires sign-in** (curl to wallet-discovery returned 429/redirect); docs public | Developer API with key (`docs.cielo.finance/api-reference/...`); no public leaderboard endpoint verified | Browser automation after login; or Cielo API key | Docs **live-verified**; app **blocked/rate-limited (429)** without session. High feature richness (platform filters) but login-gated for scraping. |
| 10 | **Dexfy** | UI `https://dexfy.app/leaderboard`; docs `https://docs.dexfy.app/docs/tracking/leaderboard` | Yes, leaderboard with boards: All, KOLs, Dexfy, Smart money, Snipers, Devs, Bots | Wallet/KOL, realized PnL, ROI, win rate, winning/losing positions, trades, volume, avg hold, open positions (signed in) | 1d / 3d / 7d / 14d / 30d | **Likely client-rendered + sign-in** (app page 738 KB with no addresses in SSR; docs public). Top 100 per chain per board | No public API found | Browser automation / app internal API | Docs **live-verified**; app address visibility **unverified** (likely login/signed-in for some fields). Solana live. |
| 11 | **QuantBloc** | `https://quantbloc.com/top-traders`; `https://quantbloc.com/base` | Yes, top traders per trading bot (23 bots incl. Axiom, GMGN, Photon, Trojan, Padre, Fomo) | Wallet, PnL, ROI, win rate, volume, trades, bot, latest trades; Axiom ~363k ranked wallets | 7D / 30D | **Yes** (public pages 200; HTML is mostly client data — only 2 Solana addresses in SSR curl) | MCP connector + paid plans (Starter $29/mo); `/connector` public | Browser scrape or MCP/API (paid); own database since 2026-05-13 for pump.fun/PumpSwap tokens only | **live-verified** (pages 200; fields visible via search; SSR address count low). Coverage limited to pump.fun-born tokens. |
| 12 | **Subglow** | `https://subglow.io/copy-trading/leaderboard/24h` (also `/7d`, `/30d`); `https://subglow.io/trader` | Yes, top Solana wallets by realized PnL | Wallet, realized PnL (24h/7d/30d), trade count, win rate | 24h / 7d / 30d | **Yes** — SSR HTML had 50 Solana addresses | No public API found | HTML scrape | **live-verified** (200, addresses + fields in HTML). Small independent site; static copy-trading marketing. |
| 13 | **uwuu.ai Trader Directory** | `https://uwuu.ai/traders` | Yes, 1,580 Solana wallets ranked by 30-day PnL | Wallet, 30d PnL, win rate, trades, profile stats | 30D | **Yes** — SSR HTML had 1,582 Solana addresses | No public API found | HTML scrape | **live-verified** (200, 1.6 MB, addresses + fields). Small site; curated + copy-trading bot upsell. |
| 14 | **DEXRabbit (Bitquery)** | `https://dexrabbit.bitquery.io/traders`; per chain `/solana/traders`, `/eth/traders`, `/bsc/traders`, `/base/traders`, `/arbitrum/traders`, `/optimism/traders`, `/arc/traders` | Yes, top 50 DEX wallets per chain by 24h volume | Wallet address, volume, trades, buys, sells, tokens, DEXs, behavior metrics | 24h (default; query supports windows) | **Yes** (search-indexed tables with addresses); direct curl **403 Cloudflare** | Bitquery GraphQL API (`Trading.Trades`, `DEXTradeByTokens`, Top Traders API) with API key; free IDE account | Browser/CF scrape; or Bitquery GraphQL with key | Pages **search-indexed**, curl **403**. Ranked by volume, not PnL; PnL can be computed via GraphQL (docs `docs.bitquery.io/docs/trading/crypto-trades-api/traders-api/`). |
| 15 | **Birdeye** | API: `GET https://public-api.birdeye.so/wallet/v2/leaderboard` (also `/defi/v2/tokens/top_traders`, `/trader/gainers-losers`); Perps UI `https://birdeyeterminal.com/perps/leaderboard`; legacy web `https://birdeye.so/trader-board?duration=7D` (returned **404** now) | Yes: wallet leaderboard, token top traders, perps trader leaderboard | Wallet `owner`, total value, realized/unrealized PnL, trade count, volume; perps: address/cohort, equity, open value, 90D T.PNL/RPNL/UPNL/ROI/Winrate, bias, leverage | 30m–90d + all_time (`interval`), perps 90D | API needs `X-API-KEY`. Homepage shows "Profitable Traders" block with addresses (search-indexed). Perps page 403/CF. | Documented REST API; key required. Wallet Leaderboard supports `sort_by` (total value, trade count, volume, realized/unrealized PnL), min/max PnL filters, `pnl_method` | JSON API with key; browser scrape for terminal; old `/trader-board` URL dead | Docs **live-verified** (`data.birdeye.so/docs/changelog/20260910-release-wallet-leaderboard-filters`); API key required; `/trader-board` 404 observed 2026-12-17 (stale index). |
| 16 | **GMGN** | UI `https://gmgn.ai/rank`; internal API `https://gmgn.ai/defi/quotation/v1/rank/{chain}/wallets/{period}?tag={type}&orderby=pnl_7d&direction=desc`; official Agent API `https://openapi.gmgn.ai` | Yes, smart money / KOL / sniper / fresh / launchpad wallet rankings | Address, name/socials, tags, balance, PnL, realized profit, win rate, trades, volume, net inflow, avg hold, 7d PnL series | 1d / 7d / 30d | **UI public in browser**; direct curl got **403 Cloudflare**; internal API needs solved browser session | Official Agent API requires API key (create at `gmgn.ai/ai`; `X-APIKEY` header, POST; docs `docs.gmgn.ai`). Third-party gateways: Firecrawl Alexandria `crypto/wallet_rank` (5 credits/call), API.SH `/gmgn/v1/smart-money` | Browser-session/Playwright/cookie scrape; or keyed official API; or paid gateway | Internal endpoints **search-indexed + curl 403**; official docs **live-verified**. Cloudflare makes this fragile. Rich fields if accessible. |
| 17 | **Photon** | UI `https://photon-sol.tinyastro.io/en/leaderboard` (points); per-token "Top Traders" tab in app | Points leaderboard public; PnL top-traders only per token | Points leaderboard (points/rank), not PnL; per-token top traders have PnL/invested/sold/remaining | Points: weekly/jackpot; token tab rolling | Leaderboard page Cloudflare **403** to curl (search-indexed); top-trader API needed `photon_ta` cookie (per public scraper) | No global PnL leaderboard API; cookie/session for per-token endpoint | Browser scrape; better: use Thrive.fi `/leaderboards/photon` or SolanaTracker `/leaderboard/photon` | **blocked (403)** direct; no global PnL board. Avoid as primary; use aggregators. |
| 18 | **Axiom** | App `https://axiom.trade`; docs `https://axiom.trade/docs/trader-scan` | Per-token "Trader Scan" (wallet-level activity/PnL for a token), no global leaderboard on Axiom itself | Per-token trader stats (PnL, win rate, sizing), wallet history | Token-level | **Login-gated app** (axiom.trade 403 to curl); docs/blog public | No public API | Use aggregators: SolanaTracker `/leaderboard/axiom`, QuantBloc `/top-traders`, Thrive (coming) | Official app **blocked (403)**; third-party `trade-on-axiom.com` is **not** official (`axiom.trade` is). No global leaderboard. |
| 19 | **CoinMarketCap DexScan** | `https://dex.coinmarketcap.com/top-traders/all/` (302 from `coinmarketcap.com/dexscan/top-traders/all/`) | Yes, "Top Traders" across chains | Period realized profit %, period win rate, PnL, turnover, txn count, top earning tokens | 7d (per page copy) | **Yes** — HTTP 200, 226 KB HTML (JS-rendered table; i18n strings present, no addresses in static HTML) | Public website; CMC API/x402 requires key (`coinmarketcap.com/api/x402/`) | Browser scrape (Playwright) or CMC API key | Redirect + page **live-verified**; table data requires JS/API not confirmed public. Moderate. |
| 20 | **DEXTools** | UI pair page "Top Traders" tab; API docs `https://developer.dextools.io/docs/start`; endpoint `GET /maker/top/{chain}/{pair}` (rate-limited) | Per-pair top traders (smart money/early buyers), not a global leaderboard | Wallet, realized PnL, total PnL, buys/sells, volume | Per pair / rolling | UI public (JS + Cloudflare); API requires key | REST API v2 with `X-API-Key` (free/paid tiers; developer portal) | Browser scrape of pair pages; or keyed API | Public feature announcement confirms Top Traders (Q2 2024 recap); docs/search-indexed; direct API not tested without key. Per-pair only → seed by enumerating trending pairs. |
| 21 | **GeckoTerminal / CoinGecko** | UI per-token "Traders" tab (e.g. pool page); API: `GET https://api.geckoterminal.com/api/v2/...` has **no traders endpoint** (swagger paths verified); CoinGecko Pro `GET /onchain/networks/{network_id}/tokens/{token_address}/top_traders` | Per-token top traders UI; API top traders on CoinGecko Pro | Top token traders with PnL, balances, avg prices, trade counts (CoinGecko); UI Trader tab ranks wallets by realized PnL | Per token; API no window param listed | UI public; API requires paid plan (**Analyst and above**) | GeckoTerminal public API (no key, 30 req/min) has pools/tokens/trades/OHLCV only. CoinGecko Pro key for `top_traders` (beta; tokens created after Sep 2023; no stablecoins/wrapped; max 50) | Browser scrape of token page Traders tab (internal API undocumented); or CoinGecko Pro API key | API surface **live-verified** (swagger). Not global; requires token seed list. |
| 22 | **DexScreener** | UI `https://dexscreener.com` token page "Top Traders" tab (per pair); public API `https://api.dexscreener.com/latest/dex/...` has **no wallet/leaderboard endpoints** (docs reference only token-profiles/boosts/pairs/search) | Per-token top traders UI only | Wallet PnL (per third-party scrapers), holder distribution | Per token | UI public in browser; direct curl got 403; public API keyless but no wallet endpoints | No official wallet/leaderboard API. Third-party Apify/RapidAPI scrapers exist | Browser scrape/third-party scraper; do not expect API | API docs **live-verified** (no wallet endpoints); UI feature **search-indexed** via scrapers (Apify `dexscreener-top-traders`). Fragile/ToS risk. |
| 23 | **Nansen** | UI `https://app.nansen.ai/smart-money`; API `https://api.nansen.ai/api/v1/smart-money/pnl-leaderboard`, also `/api/v1/...hyperliquid-address-leaderboard`, token PnL leaderboard; docs `docs.nansen.ai/api/smart-money/pnl-leaderboard` | Yes: Smart Money PnL leaderboard, Hyperliquid leaderboard, token PnL leaderboard | Wallet/label, PnL, ROI, account value, trades, win rate, labels | Configurable timeframe | UI partly search-indexed; app has sign-in wall; API key required | REST API, `api-key` header; Free plan $0 = 100 trial credits + 10 credits/day refill, 15/sec; Pro $49 (2,000 credits) | Keyed API (JSON); web scraping blocked by login | Docs **live-verified**; auth/plans **live-verified** via docs. Surprise: `https://app.nansen.ai/api/points-leaderboard/api` is public **no auth** and returned rank/evm_address/solana_address/points (not trading PnL). |
| 24 | **Dune Analytics** | Public dashboards, e.g. `https://dune.com/sliceanalytics/solana-copy-trade-wallet-leaderboards-v2` (address, alpha_score, p_alpha, total_pnl_30d, total_roi_30d, avg_size_30d, trade_count_30d, tokens_traded_30d, hold_time_minutes, blended_win_rate_weighted_30d, pnl_concentration_ratio_30d, top_token_pnl_ratio_30d); `https://dune.com/adamzjw/gmx-trader-leaderboard`; `https://dune.com/coingecko_content/eth-dex-trader-pnl-win-rate-by-market-cap-tier`; `https://dune.com/andrewmatic/top-dex-wallets-across-chains`; `https://dune.com/alex_bip/smart-money-tracker` | Yes, many community dashboards | Dashboard-dependent (wallet + PnL/ROI/win-rate/volume/trades) | 7d/30d/90d/all-time (per dashboard) | Dashboard tables usually public in browser; curl got Cloudflare **403** | API: `GET https://api.dune.com/api/v1/query/{query_id}/results/csv` with `X-DUNE-API-KEY`; credits/billing apply. Executing/writing queries consumes credits | Dune API with key → CSV/JSON; or browser scrape of dashboard | Dashboards **search-indexed** (tables read via search); curl **403**; CSV API docs **live-verified**. EVM/Solana coverage depends on dashboard SQL; verify freshness. |
| 25 | **Flipside** | Platform `https://flipsidecrypto.xyz`; API/SDK `https://github.com/FlipsideCrypto/sdk` (docs `docs.flipsidecrypto.com`) | No ready-made public wallet PnL leaderboard found; SQL Studio/dashboards can build one | Any (from SQL: swaps → wallet PnL/volume/win rate) | Custom | API key required for programmatic access (free API key at `flipsidecrypto.xyz/api-keys`) | SQL API/SDK/CLI (`flipside query create/execute/download`); free key | Write SQL over DEX swap tables, export CSV | API/SDK workflow **live-verified** via repo/docs; no curated leaderboard URL found. DIY effort. |
| 26 | **Allium** | Docs `https://docs.allium.so/api/developer/holdings/holdings-pnl`, `/holdings-pnl-history`, historical `PNL` tables | No public leaderboard; per-wallet and per-token PnL APIs | Wallet PnL, holdings, token PnL, PnL history | Custom | No — API key required | REST API `https://api.allium.so/api/v1/developer/wallet/pnl` with `X-API-KEY`; enterprise/custom SQL | API integration; you must supply wallet list or query warehouse | Docs **live-verified**; no discovery leaderboard. Enterprise-oriented. |
| 27 | **Moralis** | `GET https://deep-index.moralis.io/api/v2.2/erc20/{address}/top-gainers` (legacy) and Universal PnL "Top Traders by Token" (`docs.moralis.com/data-api/universal/pnl/top-traders`) | Per-token top-trader leaderboard (not global wallet leaderboard) | Wallet, realized/unrealized/total PnL, volume, trade count; filters `excludeLowLiquidity`, `minVolumeUsd`, `minTradeCount`; chains ETH/Base/BNB/Polygon/Optimism/Avalanche/Pulse | `period` 7d/30d/all or explicit timestamps | No — API key required | REST API, key required; realized PnL only (no unrealized calculation) | API JSON with key | Docs **live-verified** via `llms-full.txt`; CF blocked docs page to curl once. Per-token, multi-chain EVM. |
| 28 | **Covalent / GoldRush** | Product `https://goldrush.dev/products/hyperliquid-trader-tracker` (301 → docs/product); API `GET /v1/...` token top trading wallets GraphQL (Streaming API docs "being rebuilt and return in January 2027"); Hyperliquid WebSocket fills | Token top trading wallets (GraphQL); Hyperliquid trader tracker by PnL cohorts | Wallet, volume/PnL (token-level); Hyperliquid cohort positions/perps | 30d (token top wallets) | Website/product public (search-indexed); API key required | GoldRush API key; Streaming GraphQL docs temporarily offline (as of 2026-12-17); Hyperliquid WS API available | API with key; or scrape product page | Docs **live-verified** (notice that Streaming docs are offline until Jan 2027). Limited value right now. |
| 29 | **Solscan** | UI `https://solscan.io/leaderboard/account`; PRO API `GET https://pro-api.solscan.io/v2.0/account/leaderboard` | Account leaderboard **by holdings value**, not trading PnL | `sort_by=sol_values|stake_values|token_values|total_values`, page/page_size | Snapshot | Web CF **403**; PRO API requires key | PRO REST API (paid plan) | API key or browser scrape | Page **blocked (403)**; docs **live-verified**. Low relevance (holdings, not DEX performance). |
| 30 | **DeBank** | UI `https://debank.com/ranking` (paths `/ranking/locked_value`, `/ranking/dex`, `/ranking/market`, `/ranking/btc`, …) | "Web3 Social Ranking" by net worth/TVF among addresses that logged in at least once on DeBank | User, net worth, TVF/followers; chain tabs | Chart date filters (1Y/MAX) | Page public SPA (2.9 KB shell to curl; content **search-indexed**); Cloud API has no ranking endpoint | Cloud API key exists for portfolio/user data, **no leaderboard endpoint** in docs | Browser scrape only | Ranking description **search-indexed**; not DEX trading performance. Low relevance. |
| 31 | **Bybit Leaderboard** | `https://www.bybit.com/en/leaderboard`, `https://bybit.com/leaderboard/` | CEX derivatives/copy-trading leaderboard (top 500 by PnL/ROI; master traders) | Trader nickname/UID, PnL, ROI, followers; **not wallet addresses** | Daily/weekly/bi-weekly/monthly | Public page (search-indexed) | Official copy-trading API exists for CEX lead traders | Not useful for wallet discovery | No Bybit Web3 DEX wallet leaderboard found. CEX only → exclude. |
| 32 | **Bitget** | CEX copy trading `https://www.bitget.com/copy-trading/leaderboard-ranking/futures-roi` (elite traders); Bitget Wallet campaign `https://www.frontiertraders.com/campaigns/bitget-wallet` | CEX copy-trading leaderboard (usernames); Bitget Wallet volume campaign leaderboards (SOL tokens & xStocks, top 100) | CEX: nickname, ROI, PnL, copiers. Campaign: volume leaderboard (wallet addresses likely) | 30D / weekly | CEX public; campaign page CF **403** to curl (search-indexed) | No persistent DEX wallet leaderboard API found | Browser scrape of campaign pages (temporary) | CEX leaderboard not addresses; Bitget Wallet leaderboard campaign-only. Low/medium. |
| 33 | **Openchainbench Perps** | `https://openchainbench.com/perps/leaderboard` | Yes, perp trader PnL leaderboard across Hyperliquid, Extended, Pacifica | Trader address, PnL (24h/7d/30d), venue-reported stats | 24h / 7d / 30d | **Yes** — HTTP 200, 955 KB HTML with real EVM addresses | No public API found | HTML scrape | **live-verified** (200, addresses present). Useful supplement to Hyperliquid. |
| 34 | **SoDEX** | `https://sodex.com/leaderboard` | Yes, spot/futures trader leaderboard | Rank, truncated trader address → explorer link, PNL (30D), Volume (30D) | 30D | **Yes** — HTTP 200 HTML, addresses search-indexed | No public API found | HTML scrape | **live-verified** (200). Small/new perp DEX. |
| 35 | **Blockmetric (Hyperliquid)** | UI `https://blockmetric.io/traders`; API docs `https://blockmetric.io/docs/api/traders` | Yes, Hyperliquid leaderboard + win rate/hold time/drawdown/style | Address, PnL, ROI, win rate, holding time, drawdown | Multiple | UI public (search-indexed); docs say "same data on website, no key needed" | REST `GET /api/v1/traders` (paginated, key per docs) | JSON API or HTML scrape | **search-indexed**; derived from Hyperliquid stats — prefer official file first. |
| 36 | **Vybe Network** | `GET /v4/tokens/{mintAddress}/top-pnl-traders`; live demo `https://solana-top-traders-api.vybenetwork.com`; docs `https://docs.vybenetwork.com/docs/top-traders-pnl` | Token-level top traders on Solana | Trader address, labels, realized/unrealized PnL, buy/sell volume, trade counts | 1d / 7d / 30d | API key/demo | REST API (limit ≤ 1000) | API JSON | Docs **live-verified**; token-level, not global. |
| 37 | **Kaito** | `https://kaito.ai/leaderboard` | Social attention/mindshare leaderboard (X accounts), not wallet performance | Handles, mindshare, sentiment | Rolling | Public | — | — | Not a wallet source; excluded from adapters. |

Also seen but not deeply verified: Hyperliquid trackers **Underhyper** (`underhyper.com/data/leaderboard/`), **Tape Perp** (`tapeperp.com/leaderboard`), **Coperral** (`coperral.com/data/leaderboard`), **Swolecharts**, **Dexly**, **Openchainbench** (above), all derived from Hyperliquid's public stats; **DEXRabbit** (Bitquery) and **Dexploit API** (`docs.dexploit.dev/api-reference/leaderboards-&-kols/top-wallets-by-realized-pnl`) are additional API-backed leaderboards not independently probed.

---

## 2. Source-by-source notes (what was actually observed)

### 2.1 Keyless public APIs (best automation targets)

**Hyperliquid official leaderboard file**
- `GET https://stats-data.hyperliquid.xyz/Mainnet/leaderboard` → `200`, `Content-Type: application/json`, `Content-Length: 39804213`, `Last-Modified` current, CloudFront/S3. Keys: `leaderboardRows[]` with `ethAddress`, `accountValue`, `windowPerformances` (`day`, `week`, `month`, `allTime` each `{pnl, roi, vlm}`), `prize`, `displayName`.
- No auth, no API key. This is Hyperliquid's own leaderboard dataset (also hosts `/Mainnet/` variants). Streaming/range requests work (`Accept-Ranges: bytes` observed).
- Limitation: perps only; EVM addresses (`0x…`); no win rate/trade count; 40 MB full download.
- UI mirror: `https://app.hyperliquid.xyz/leaderboard`.

**Binance Web3 leaderboard**
- Confirmed working request:
  `GET https://web3.binance.com/bapi/defi/v1/public/wallet-direct/market/leaderboard/query/ai?chainId=CT_501&period=30d&tag=ALL&sortBy=0&orderBy=0&pageNo=0&pageSize=5`
  → `200`, JSON `{"code":"000000","data":{"data":[{"address":"BSWzqnWrir5s54Fa94GEwBi1CSAR1q6Nio9JGsPGFcy1","addressLabel":"gatsby","addressTwitterUrl":"https://x.com/gtsb","tags":["KOL"],"realizedPnl":…,"realizedPnlPercent":…,"dailyPNL":[…],"winRate":…,"totalVolume":…}, …]}}`.
- Chain IDs: `56` BSC, `CT_501` Solana, `8453` Base, `1` Ethereum. Periods: `7d/30d/90d`. Tags: `ALL/KOL/MPC`. `sortBy`: `0` PnL, `20` WinRate, `30` Volume, `50` TradeCount, `60` RecentActivity, `70` ProfitRate, `80` TokenCount. `pageNo` starts at 0; `pageSize` max 20.
- Official skill docs describe the exact fields and params: `https://github.com/binance/binance-skills-hub/blob/main/skills/binance-web3/binance-leaderboard` and `.../crypto-market-rank`.
- No auth header needed. Caveat: undocumented public BAPI — could change; UI `https://web3.binance.com/en/leaderboard?chain=bsc&timeframe=30d` is the canonical page.

**Orderly Public Info API**
- `POST https://api.orderly.org/v1/public/query` with `{"type":"topAddresses","symbol":"PERP_BTC_USDC","sort_by":"pnl_7d","limit":50}` → verified `200` with real `address`, `pnl_24h/7d/30d`, `volume_*`, `win_rate_*`, `trade_count_24h`, `avg_trade_size`, `position_count`.
- Zero auth, 24 query types, independent rate-limit pool; docs: `https://orderly.network/docs/build-on-omnichain/public-info-api/overview` and `.../platform/top-addresses`.
- Perps DEX only; 30-min cache; `limit` 1–200; cursor pagination.

### 2.2 Public HTML/SSR leaderboards (no login)

- **OKX Wallet Smart Money Leaderboard** — `https://web3.okx.com/copy-trade/leaderboard/solana` returned `200` (209 KB HTML) with Solana wallet addresses and embedded `rankingInfos` JSON (`addressAlias`, `avgBuySize`, …), headers `7D PnL`, `7D profit rate`, `7D win rate`, `Avg buy`, `Top earning tokens`, `Volume`, `Transactions`. The JSON API behind it (`https://web3.okx.com/api/v6/dex/market/leaderboard/list?chainIndex=501&timeFrame=1&sortBy=1`) returned `402` x402 payment-required (200 units of USDG/USDT0 on X Layer) — a notable monetization change. Use HTML/embedded JSON if ToS-permitted.
- **Thrive.fi** — `/leaderboards` (200, 104 KB), `/leaderboards/hyperliquid` (200, 567 KB, 738 EVM addresses), `/leaderboards/photon` (200, 445 KB, 255 Solana addresses). Covers Photon, GMGN, Bloom, Hyperliquid; fields PnL/ROI/win rate/volume/trades/account value.
- **Solana Tracker** — `/leaderboard/pnl` (200, 322 KB, 25 Solana addresses), `/leaderboard/photon` (200, 511 KB), etc. Platform boards for Axiom, Photon, Bloom, FOMO, GMGN, Pump.fun, Terminal, Kolscan.
- **DexTrading.com** — `/top-traders` (200, 643 KB, 32 EVM + 242 Solana addresses), `/trending-traders`; fields PnL/ROI/win rate/volume/trades/median hold.
- **Subglow** — `/copy-trading/leaderboard/{24h,7d,30d}` (200, 50 Solana addresses) ranked by realized PnL.
- **uwuu.ai** — `/traders` (200, 1.6 MB, 1,582 Solana addresses) 30d PnL directory.
- **Openchainbench** — `/perps/leaderboard` (200, 955 KB, EVM addresses) Hyperliquid/Extended/Pacifica.
- **SoDEX** — `/leaderboard` (200) rank/address/30D PnL/volume.
- **Orderly dashboard** — `/leaderboard` (200) address/perp volume/fees/realized PnL.
- **QuantBloc** — `/top-traders` (200, client-heavy HTML; per-bot rankings; MCP + paid plans).
- **Dexfy** — `/leaderboard` (200, client-rendered; docs fully describe boards/windows/top 100 per chain).
- **Arkham DEX leaderboard** — `https://intel.arkm.com/dex/leaderboard` → `301` to `https://arkm.com/dex/leaderboard` (CF 403 to curl; search-indexed table: Realized P&L, Bought, Sold, W/L, Avg Hold, Top Tokens, "Best to Copy").
- **CoinMarketCap DexScan** — `https://dex.coinmarketcap.com/top-traders/all/` (200, 226 KB JS app; fields period realized profit %, period win rate, PnL, turnover, txn count, top earning tokens).
- **Birdeye** — homepage "Profitable Traders" block (search-indexed); `https://birdeye.so/trader-board?duration=7D` returned **404** on 2026-12-17 (search-index stale/moved); perps leaderboard `https://birdeyeterminal.com/perps/leaderboard` is CF 403 to curl but search-indexed with full columns.

### 2.3 Login/API-gated sources (key needed)

- **Cielo** — Wallet Discovery (app) requires sign-in; docs describe all filters (PnL, ROI, win rate, copy score, hold time, platform tags). API exists with key. `curl` to app returned `429`.
- **Nansen** — REST API key (`api-key` header). Endpoint verified: `POST /api/v1/smart-money/pnl-leaderboard` (docs: `https://docs.nansen.ai/api/smart-money/pnl-leaderboard`), plus Hyperliquid and token PnL leaderboards. Free plan: 100 trial credits + 10/day refill; Pro $49/mo. **Surprise**: `GET https://app.nansen.ai/api/points-leaderboard/api` is documented "No authentication required" and returned live JSON (`points`, `evm_address`, `solana_address`, `rank`, `tier`, `display_name`) — points, not trading PnL.
- **Birdeye API** — `GET https://public-api.birdeye.so/wallet/v2/leaderboard` with `X-API-KEY`. 2026-09-10 changelog adds `interval` (30m–90d, all_time), `sort_by` (total value, trade count, volume, realized PnL, unrealized PnL), min/max PnL filters, `pnl_method`. Also `GET /defi/v2/tokens/top_traders` and `GET /trader/gainers-losers`.
- **GMGN** — official Agent API at `https://openapi.gmgn.ai` requires API key (`X-APIKEY` + `timestamp` + `client_id`; create at `gmgn.ai/ai`; docs `docs.gmgn.ai/index/gmgn-agent-api`). Browser-validated internal endpoints: `/defi/quotation/v1/rank/{chain}/wallets/{period}?tag={type}&orderby={field}&direction={dir}` (e.g. `tag=smart_degen`, `orderby=pnl_7d`), plus `/api/v1/wallet_stat/{chain}/{wallet}/{period}`. Cloudflare 403 to plain curl.
- **Dune** — dashboard tables are public in browser; programmatic CSV via `GET https://api.dune.com/api/v1/query/{query_id}/results/csv` with `X-DUNE-API-KEY` (credits/billing). Curl to dune.com got CF 403.
- **Flipside** — free API key; SQL/SDK/CLI (`flipside query create`, `query execute`, `query-run download`). No prebuilt wallet leaderboard found.
- **Allium** — `X-API-KEY`; `POST/GET https://api.allium.so/api/v1/developer/wallet/pnl` and PnL history; no leaderboard endpoint.
- **Moralis** — API key; Universal PnL top traders by token (`/data-api/universal/pnl/top-traders`); realized PnL only; EVM chains + Pulse.
- **Covalent/GoldRush** — API key; Streaming GraphQL docs temporarily rebuilt (return Jan 2027); Hyperliquid trader tracker product page.
- **Solscan PRO** — `GET https://pro-api.solscan.io/v2.0/account/leaderboard` with key; sorts by SOL/stake/token/total values (holdings, not PnL).
- **GeckoTerminal / CoinGecko** — GeckoTerminal free public API v2 has no traders endpoint; CoinGecko Pro `GET /onchain/networks/{network_id}/tokens/{token_address}/top_traders` requires Analyst+ plan; UI "Traders" tab is undocumented/browser-only.
- **DexScreener** — public API has no wallet/leaderboard endpoint; UI per-token "Top Traders" exists; third-party scrapers (Apify `crypto-scraper/dexscreener-top-traders-scraper`, `agenscrape/dexscreener-top-traders`; RapidAPI) rely on it. Direct curl to token page got 403.
- **DEXTools** — REST v2 with API key (developer portal); `GET /maker/top/{chain}/{pair}` for pair top traders; Top Traders tab launched 2024, per-pair not global.
- **Axiom** — app login-gated; per-token Trader Scan only; aggregated by SolanaTracker/QuantBloc/Thrive.
- **Photon** — points leaderboard page CF 403; per-token top-trader API required `photon_ta` cookie in public scraper (`github.com/nvaba/solana-token-top-traders`); no global PnL board.
- **Bitquery/DEXRabbit** — public HTML 403 CF; GraphQL API with key, free IDE account; Trading/Trades and DEXTradeByTokens cubes support top-trader queries (`docs.bitquery.io/docs/trading/crypto-trades-api/traders-api/`).
- **Vybe Network** — Solana token top traders API (`GET /v4/tokens/{mintAddress}/top-pnl-traders`, demo at `https://solana-top-traders-api.vybenetwork.com`).

### 2.4 Non-address or low-relevance rankings

- **DeBank `/ranking`** — "Web3 Social Ranking"; only addresses that logged in at least once, ranked by net worth and TVF/followers. No DEX PnL.
- **Solscan `/leaderboard/account`** — account holdings leaderboard.
- **Bybit `/leaderboard`** — CEX copy-trading top 500 by PnL/ROI (nicknames/UIDs).
- **Bitget copy-trading leaderboard** — CEX elite traders (usernames).
- **Bitget Wallet Frontier Traders** — time-boxed Solana volume campaign (`frontiertraders.com/campaigns/bitget-wallet`, top 100 SOL token/xStocks traders, 50k USDC), not a persistent PnL board.
- **Kaito** — social mindshare leaderboard, no wallet performance.

---

## 3. Recommended first adapters

Ordered by (public access × field quality × ease of parsing × chain coverage):

1. **Hyperliquid official stats JSON** (`https://stats-data.hyperliquid.xyz/Mainnet/leaderboard`)
   - Keyless, complete, multi-window PnL/ROI/volume per `ethAddress`; trivial JSON parse. Use `Accept-Encoding: gzip`/range or cache the 40 MB file. Covers all Hyperliquid perps traders; best source for strong historical perp performance.

2. **Binance Web3 leaderboard API** (`web3.binance.com/bapi/defi/v1/public/wallet-direct/market/leaderboard/query/ai`)
   - Keyless, 4 chains (BSC/Solana/Base/ETH), 7d/30d/90d, rich fields (realizedPnl, winRate, volume, tx counts, tags, dailyPNL, top tokens). Watch the 20-row page cap and undocumented status; use official skill docs as contract.

3. **Orderly Public Info API** (`POST https://api.orderly.org/v1/public/query`, `type: topAddresses`)
   - Keyless, documented, multi-window PnL/volume/win-rate, cursor pagination, 30-min cache. Easiest well-documented perp-DEX source besides Hyperliquid.

4. **OKX Wallet Smart Money Leaderboard HTML** (`https://web3.okx.com/copy-trade/leaderboard/solana` + other chains)
   - Public SSR with Solana addresses + embedded `rankingInfos`; fields 7D PnL/profit rate/win rate/volume/tx/top tokens. API is x402-paid (402), so parse HTML/embedded JSON unless paying.

5. **Thrive.fi leaderboards** (`https://thrive.fi/leaderboards/{photon,gmgn,bloom,hyperliquid}`)
   - Public SSR tables with addresses; gives Solana platform-specific leaderboards (Photon/GMGN/Bloom) that are otherwise cookie/CF-gated, plus Hyperliquid duplicate. Simple HTML table parse.

6. **Solana Tracker leaderboard pages** (`https://www.solanatracker.io/leaderboard/{pnl,photon,axiom,gmgn,...}`)
   - SSR pages with addresses and filters (PnL/ROI/volume/win rate/trades; 1d–90d). Upgrade path: keyed API `GET /v2/pnl/leaderboard/top` for structured JSON with 500k-wallet depth.

7. **DexTrading.com / Subglow / uwuu.ai / Openchainbench** (HTML SSR)
   - Quick zero-auth seed lists: DexTrading (multi-chain, 7d/30d, PnL/ROI/win rate), Subglow (Solana 24h/7d/30d), uwuu (1,580 Solana 30d), Openchainbench (Hyperliquid/Extended/Pacifica perps).

8. **Dune dashboards via API key** (`https://api.dune.com/api/v1/query/{query_id}/results/csv`)
   - Best for EVM + custom metrics (e.g. GMX trader leaderboard, ETH DEX trader PnL/win-rate, Solana copy-trade leaderboards v2). Requires Dune credits; verify each dashboard's freshness/SQL before trusting.

9. **Arkham DEX leaderboard** (`https://arkm.com/dex/leaderboard`)
   - High-value fields (Realized P&L, Bought/Sold, W/L, Avg Hold, Top Tokens) if Cloudflare/browser automation is available; otherwise use Arkham's paid API.

Deferred/low priority: Photon and Axiom native apps (CF/login, no global PnL board), GMGN internal API (CF; official keyed API if a key is available), Cielo/Dexfy (login-gated), Birdeye/DEXTools/Nansen/Moralis/CoinGecko (keyed and generally token-level or premium), Solscan/DeBank/Bybit/Bitget (not wallet trading performance).

---

## 4. Surprises and caveats

- **Arkham has a dedicated DEX Leaderboard** at `arkm.com/dex/leaderboard` (formerly `intel.arkm.com/dex/leaderboard`) with realized P&L, bought/sold, W/L, average hold and "Best to Copy" — not just its holdings leaderboards or Polymarket Elo.
- **OKX's smart-money leaderboard API is now x402-paywalled** (`HTTP 402`, 200 units USDG/USDT0 on X Layer) while the HTML page remains publicly readable with addresses and embedded data.
- **Nansen exposes a keyless points leaderboard** (`https://app.nansen.ai/api/points-leaderboard/api`) returning EVM + Solana addresses and ranks (points, not PnL).
- **Binance exposes a keyless public Web3 wallet leaderboard BAPI** with rich fields; the UI page itself returned 202/empty to curl, so use the API.
- **Hyperliquid's full leaderboard is a single 39.8 MB public JSON** — no auth, every window in one payload.
- **Orderly has a fully documented, zero-auth `topAddresses` API** with PnL/win-rate/volume windows.
- **CoinMarketCap DexScan moved to `dex.coinmarketcap.com/top-traders/all/`** and is JS-rendered; old `coinmarketcap.com/dexscan/...` 302s there.
- **Birdeye's public `/trader-board` URL returns 404** despite still being search-indexed; the documented `/wallet/v2/leaderboard` API requires `X-API-KEY`.
- **GeckoTerminal's public API has no "traders" endpoint** (swagger verified) even though the site has a Traders tab; CoinGecko Pro's `top_traders` endpoint is Analyst-tier+.
- **DexScreener's public API has no wallet/leaderboard endpoints**; only the per-token UI (and paid scrapers) expose top traders.
- **Bybit and Bitget public leaderboards are CEX copy-trading (usernames)**, not on-chain wallet addresses; no Bybit Web3 wallet leaderboard surfaced.
- **Cloudflare 403 to plain curl** on Arkham, Dune, DEXRabbit, GMGN, Photon, Axiom, Solscan, Birdeyeterminal, FrontierTraders; browser automation or official APIs required.
- **Search-index staleness**: Birdeye trader-board, Arkham old domain, and CMC old path all differed from current live behavior — always re-verify URLs before wiring.
- **Platform aggregation is a shortcut**: Thrive.fi / SolanaTracker / QuantBloc / Cielo cover Photon/Axiom/GMGN wallets without touching those platforms' Cloudflare/login walls (but their freshness/methodology may differ; compare before trusting).

---

## 5. Exact commands / queries used (sample log)

```bash
# Hyperliquid official leaderboard (40 MB JSON, keys sampled)
curl -s --max-time 60 -r 0-4000 https://stats-data.hyperliquid.xyz/Mainnet/leaderboard
curl -sS -I https://stats-data.hyperliquid.xyz/Mainnet/leaderboard

# Binance Web3 public leaderboard API (verified 200)
curl -s -A "Mozilla/5.0" \
 "https://web3.binance.com/bapi/defi/v1/public/wallet-direct/market/leaderboard/query/ai?chainId=CT_501&period=30d&tag=ALL&sortBy=0&orderBy=0&pageNo=0&pageSize=5"

# Orderly zero-auth topAddresses (verified 200)
curl -s -XPOST -H "Content-Type: application/json" https://api.orderly.org/v1/public/query \
 -d '{"type":"topAddresses","sort_by":"pnl_7d","limit":3}'

# OKX leaderboard page (200, embedded rankingInfos) + API (402 x402)
curl -s -L -A "Mozilla/5.0" "https://web3.okx.com/copy-trade/leaderboard/solana" -o /tmp/okx.html
curl -s -A "Mozilla/5.0" "https://web3.okx.com/api/v6/dex/market/leaderboard/list?chainIndex=501&timeFrame=1&sortBy=1"

# Arkham DEX leaderboard redirect (301 -> arkm.com/dex/leaderboard; CF 403)
curl -s -D - -o /dev/null -A "Mozilla/5.0" "https://intel.arkm.com/dex/leaderboard"

# CoinMarketCap DexScan redirect (302 -> dex.coinmarketcap.com/top-traders/all/)
curl -s -L -A "Mozilla/5.0" "https://coinmarketcap.com/dexscan/top-traders/all/" -o /tmp/cmc2

# Public SSR leaderboards (200 + address counts)
curl -s -L -A "Mozilla/5.0" "https://thrive.fi/leaderboards/hyperliquid"
curl -s -L -A "Mozilla/5.0" "https://thrive.fi/leaderboards/photon"
curl -s -L -A "Mozilla/5.0" "https://www.solanatracker.io/leaderboard/pnl"
curl -s -L -A "Mozilla/5.0" "https://dextrading.com/top-traders"
curl -s -L -A "Mozilla/5.0" "https://subglow.io/copy-trading/leaderboard/30d"
curl -s -L -A "Mozilla/5.0" "https://uwuu.ai/traders"
curl -s -L -A "Mozilla/5.0" "https://openchainbench.com/perps/leaderboard"
curl -s -L -A "Mozilla/5.0" "https://sodex.com/leaderboard"
curl -s -L -A "Mozilla/5.0" "https://orderly-dashboard.orderly.network/leaderboard"

# GeckoTerminal swagger paths (no traders endpoint)
curl -s https://api.geckoterminal.com/docs/v2/swagger.json | jq -r '.paths | keys[]'

# Nansen public points leaderboard (no auth)
curl -s -A "Mozilla/5.0" "https://app.nansen.ai/api/points-leaderboard/api"

# Docs verified
curl -s https://raw.githubusercontent.com/binance/binance-skills-hub/main/skills/binance-web3/binance-leaderboard/references/cli.md
curl -s https://orderly.network/docs/build-on-omnichain/public-info-api/platform/top-addresses.md
curl -s https://docs.nansen.ai/api/smart-money/pnl-leaderboard
curl -s https://docs.solanatracker.io/data-api/pnl-v2/leaderboard/solana-traders-leaderboard
curl -s https://data.birdeye.so/docs/changelog/20260910-release-wallet-leaderboard-filters
curl -s https://pro-api.solscan.io/pro-api-docs/v2.0/reference/v2-account-leaderboard.md
```

Representative `web_search` queries used:
- `DEX trading leaderboard wallet address PnL ranking`
- `DEXTools top traders leaderboard wallet ranking`
- `GMGN smart money wallet ranking leaderboard API`
- `Birdeye top traders wallet leaderboard API endpoint`
- `GeckoTerminal top traders leaderboard API`
- `DexScreener top traders leaderboard wallet ranking`
- `Photon trading terminal top traders wallet leaderboard API`
- `Axiom trade Solana leaderboard wallets PnL`
- `DeBank top traders leaderboard API wallet ranking`
- `Arkham Intelligence leaderboard top traders wallets`
- `Nansen top traders leaderboard wallet ranking API`
- `Dune Analytics DEX trader leaderboard dashboard wallet PnL`
- `Flipside Crypto DEX trader leaderboard wallet PnL`
- `Allium DEX trader leaderboard API wallet`
- `Moralis top crypto traders wallet leaderboard API`
- `Covalent GoldRush top traders leaderboard API`
- `Binance DEX trading competition leaderboard wallet address`
- `OKX DEX top traders leaderboard wallet ranking`
- `Bybit DEX trading leaderboard top traders wallet`
- `Bitget DEX top traders leaderboard wallet ranking`
- `Hyperliquid stats leaderboard API endpoint`
- `CoinMarketCap CoinGecko DEX top traders leaderboard wallet`
- `"intel.arkm.com/dex/leaderboard" OR "Arkham DEX Leaderboard" top traders copy`
- `"dexscan/top-traders" coinmarketcap 7d PnL win rate`
- `Birdeye "trader-board" profitable traders 7D PnL page`
- `thrive.fi leaderboards top traders wallet PnL Solana`
- `QuantBloc top traders Solana wallets leaderboard API`
- `Dexfy leaderboard API wallet realized PnL docs`
- `orderly public info api top-addresses endpoint api.orderly.org`
