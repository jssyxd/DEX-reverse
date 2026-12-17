# Public social / community sources for DEX trader wallets

Date: 2026-12-17. Read-only research. Every URL below was either read directly in this session, or is marked as search-snippet-only / blocked. Facts observed are separated from hypotheses (`[HYPOTHESIS]`). No login was attempted, no write/post action was performed, and no platform check was retried after `NEED_LOGIN` / `RATE_LIMITED` / `PLATFORM_BLOCKED` / `UPSTREAM_BROKEN`.

## 0. Access status observed in this session

| Channel / platform | Result |
|---|---|
| Web search + direct page read | Working; used for all categories. Several sites return Cloudflare 403 to automated fetch (Medium, Zhihu, rattibha, DEXRabbit, disboard, top.gg, KolQuest 503). |
| `agent-reach github search` | `RATE_LIMITED` ("wait 3570 seconds") → stopped. Repos were still verified via web search + direct GitHub page/raw reads. |
| `agent-reach reddit search` | Public-web Exa backend `RATE_LIMITED`; opencli backend `UPSTREAM_BROKEN` → stopped. Reddit threads were readable directly through the tool's Redlib mirror (`safereddit.com`). |
| `agent-reach v2ex node solana` | OK (`v2ex-api`). |
| `agent-reach bilibili search` | OK (`bili-cli`). |
| `agent-reach youtube search` | OK (`yt-dlp`). |
| `agent-reach xueqiu search` | `ok:true` but 0 items (`tencent` backend); no DEX wallet results surfaced. |
| `agent-reach xiaohongshu search` | `UPSTREAM_BROKEN` (OpenCLI extension release HTTP 403) → stopped. Login-gated channel. |
| `agent-reach twitter search` | `UPSTREAM_BROKEN` (same OpenCLI 403) → stopped. X pages mostly return 404/blocked to unauthenticated fetch. |
| Discord | Not publicly indexable; directory pages return Cloudflare 403; message content requires login. Treated as login-gated. |

---

## 1. Master source table

Legend: **Confirmed** = content or concrete address evidence observed in this session. **Snippet** = confirmed only from search result snippet because direct fetch was blocked. **Blocked / gated** = not reachable read-only. **Hypothesis** = plausible but not verified.

| # | Community / platform | Confirmed source & sample URL | Address evidence | How to extract / normalize | Reliability & caveats | Access / legal / ToS | Status |
|---|---|---|---|---|---|---|---|
| 1 | X / Twitter — on-chain analysts | `https://x.com/lookonchain`; mirror feed `https://www.lookonchain.com/feeds/71685` (relays `https://x.com/ai_9684xtpa/status/2096477465032233441`); article `https://www.lookonchain.com/articles/1063` | Article 1063 lists full Solana addresses (`Chbkocic…SMQ`, `5ow9M5…b6U`, `3cBB2Z…vT`, etc.) plus source X links and screenshots. Feed 71685 shows shortened `GZetT…1J2vq` + source link. `@PeepRadars` posts "N smart wallets just bought" without addresses in snippet. | Prefer Lookonchain full articles/mirror; regex Solana base58 / EVM 0x40; shortenings cannot be expanded without the linked explorer/Nansen/X post; OCR screenshots. | Analyst claims are second-hand; screenshots can be stale/selective; X posts can promote tokens; shortened addresses ambiguous. | Public pages; X ToS prohibits scraping without API; read-only; rate-limit; no login automation. | Confirmed |
| 2 | X / Twitter — Nansen, researchers, threads | `https://nansen.ai/post/top-10-memecoin-wallets-to-track-for-2025`; `https://x.com/nansen_ai/status/1966352085630534096` (snippet); `https://x.com/nobrainflip/article/2106482349839876484`; `https://x.com/traderview2/status/2119804454564225353`; `https://threadreaderapp.com/thread/1855683076736864473`; `https://x.com/0x_zibu/status/1882345639218118884` | Nansen blog gives full Solana addresses (e.g. `4EtAJ1p8…ARUj6`, `8zFZHu…c7Zd`, `H2ikJvq…Xy3K`) and `app.nansen.ai/profiler?address=…` links. Threads (nobrainflip "100 most profitable", QuantumFlow Hyperliquid, CryptoNobler threads) likely contain addresses in text/images. | Extract `app.nansen.ai/profiler?address=` params, regex addresses, OCR images; use Thread Reader / rattibha mirrors where public. | Vendor content marketing ("top wallets to track") often based on selected timeframes; Hyperliquid threads are perps not spot DEX. | X pages block/404 unauthenticated; use public mirrors/search snippets; no automated login. | Confirmed (blog/feed); Snippet/Blocked (X pages, Medium-like articles) |
| 3 | Reddit — r/copy_trade | `https://www.reddit.com/r/copy_trade/comments/1mvqtip/august_20th_2025_profitable_solana_wallets_for` | Daily/monthly tables with **full Solana addresses**, risk score, backtest ROI (SOL), portfolio value, SOL balance, farming ratio. Example rows: `GP2iGiR9…oTbA`, `CFrS1jBP…nRa`, `3XtpeFJQ…hg1Gz` (+$395k portfolio). | Fetch thread markdown via Redlib mirror; parse markdown tables; regex base58; capture claimed metrics as untrusted metadata. | OP promotes Odinbot/Copy.money referral links; "risk score" is OP's own; sample sizes small; farming/copy-trade exploitation risk; tables can be stale or shilled. | Reddit ToS/API limits; public read via mirror only in this env; no DMs/posting; respect rate limits. | Confirmed |
| 4 | Reddit — r/solana | `https://www.reddit.com/r/solana/comments/1gyehdz/how_is_this_wallet_doing_this_99_win_rate_306_mil/`; `…/1brz1vc/`; `…/1i652lz/`; `…/1dic6bz/`; `…/1cpjsa5/` | Thread 1gyehdz contains a full address `5CcLBq4j…Lbxbt` and commenters identify controller `vpeNALD…ax38b`; identifies it as a MEV/sandwich bot. Other threads ask for copy-trade wallets or discuss influencer wallets. | Parse post body + comments; regex addresses; also collect `dexcheck.ai/app/wallet-analyzer/<addr>` and explorer links in comments. | Community speculation; commenters can be wrong; MEV bots are "profitable" but not copyable; scam DM risk. | Same as above; Reddit auto-mod warns of scammers; read-only. | Confirmed |
| 5 | Discord — public servers / bot alerts | Directories: `https://disboard.org/server/1483213783248666644` (Smart Money Tracker Discord), `https://top.gg/discord/servers/803829485613432832` (Sol \| Whale Tracker), `https://disdex.io/server/1483213783248666644`; bots: SpyBot, Cielo, GMGN, Trojan, BullX | Servers post smart-money/whale alerts and watchlists; channels may contain shortened/full addresses or explorer links. | No public read path. If authorized, export message links manually / use Discord API with bot token and membership; regex same as elsewhere. | Highest spam/scam/promotion density; invite-only servers disappear; alert rules unknown. | Login-gated; Discord ToS forbids automated self-bot/scraping; no bypass, no login. | Blocked / login-gated (directories 403) |
| 6 | Telegram — public preview channels | `https://t.me/s/solana_whales_tracker` (1.15K subs, 24.2K links); `https://t.me/s/solanawhaletracking` (352 subs, 245K links); `https://t.me/smartmoney_solana_alert`; `https://t.me/gmgnsignals` (26.4K members, signals); `https://t.me/s/zibutalk` (AiCoin KOL list in `https://t.me/zibutalk/79`) | `t.me/s/solanawhaletracking` shows `From:`/`To:` full addresses inside `solscan.io/account/<addr>` hrefs while display text is truncated (`4G5Fqe...mcbNqu`). `solana_whales_tracker` posts token mint + `solscan.io/tx/<sig>` links and shortened whale tags (`9vKQK`, `EMp11`). `zibutalk/79` is a downloadable file of ~100 KOL addresses per AiCoin article. | Fetch `https://t.me/s/<channel>` HTML; parse `tgme_widget_message_text` **and hrefs**; resolve `solscan.io/tx/<sig>` → `getTransaction` for from/to; parse inline code token mints; treat shortened tags as non-addresses. | Affiliate/referral links (Axiom, GMGN, Trojan) in alerts; "whale" ≠ profitable; alerts can be stale; channels may be paid shills. | Public preview only; Telegram ToS/rate limits; no joining/login needed for `/s/`; stop on login wall. | Confirmed |
| 7 | Telegram / chain.fm community watchlists | `chain.fm` public channels mirrored in `https://raw.githubusercontent.com/nvimts/awesome-solana-smart-money/main/chain_fm.md`; docs `https://docs.chain.fm` | 600 Solana addresses collected from 16 chain.fm channels (recorded 2025-03-07), deduplicated, raw file confirmed. Channel names are Chinese smart-money watchlists ("Mason的金狗猎手", "What smart money buy", "OnePollo Clever Wallet", etc.). | Download raw markdown; validate base58; map to chain.fm labels via search (read-only UI). | Addresses are channel-owner uploads; README itself warns not to blindly copy, some wallets farm copy-traders, many inactive. | MIT-licensed repo; chain.fm ToS; no login. | Confirmed |
| 8 | Farcaster | `https://farcaster.xyz/~/channel/data`, `/~/channel/solana`, `/~/channel/base`, `/~/channel/ethereum`; `https://farcaster.xyz/tator-onchain`, profiles like `sci`, `0xcoral`, `rdin777` | No curated wallet list found. Public channel casts may link explorers/screenshots; Farcaster wallet/mini-app accounts (e.g. Tator Trader) exist. | Search casts via public pages/search; parse cast text and embeds; use public Snapchain/Hub HTTP APIs read-only if available. | Low signal-to-noise; addresses usually in images or external links; no verified leaderboard found. | Public pages; respect rate limits; no login. | Hypothesis / low-yield |
| 9 | YouTube | `agent-reach youtube search "copy trade smart money wallets solana"`: `https://www.youtube.com/watch?v=lexMC_GIURs` (Monty, Axiom + Discord in desc), `Q0gu9yH2O0s` (Orangie), `uAzaNPndgeE`, `R3oM7tqzM1s`, `iwsSUuw9DrY`, `jwcogQ77ogU`; `sndDeGa8_mg` via lily.ai notes | Addresses appear in screen recordings of GMGN/Axiom leaderboards, pinned comments, or repo/Telegram links; descriptions mostly promote Axiom/Discord bots. | Use `agent-reach youtube subtitle/transcribe` for spoken/description text; OCR video frames for screenshots; regex addresses; resolve linked tools. | Tutorial content is affiliate-driven, often stale; "wallets to copy" videos often sell bots; no structured lists. | YouTube ToS; use metadata/subtitles via agent-reach rather than bulk downloading; no login. | Confirmed (search results); addresses require OCR/manual |
| 10 | Medium | `https://medium.com/@gemQueenx/best-solana-meme-coin-wallet-traders-for-copy-trading-insider-wallets-4353930b33b9`; `https://medium.com/@fxmbrand/7-solana-whale-wallets-worth-watching-in-2026-and-the-4-step-method-pros-use-to-find-the-other-60fff9026c7b`; `https://medium.com/@duacrypto/these-wallets-buy-memecoins-every-day-that-explode-at-50-400x-dc86d31f47c3`; Chinese `@senlonlee/...` | Titles explicitly promise wallet lists ("insider wallets", "7 Solana whale wallets", "wallets buy memecoins every day"). Direct fetch blocked by Cloudflare 403; content not verified. | Use Medium RSS `medium.com/feed/@<user>` or public mirrors/wayback; parse text + images (OCR). | Likely promotional/SEO content; addresses may be outdated or fabricated; verify on-chain. | Medium ToS blocks scraping; public read only; no login. | Snippet; direct fetch blocked |
| 11 | Mirror / Paragraph | `https://mirror.xyz/cielofinance.eth/lGF9foMeMb5qbKh24UlaD6aqqxjNoYdH5E3lAMajg84` → `paragraph.com/@cielofinance/exploring-the-arbitrum-ecosystem-with-cielo` | No raw addresses in article; links to Cielo public explore list preview `https://app.cielo.finance/feed/preview/2313-GMX-Perps-Leaders-📊` and GMX leaderboard. | Follow outbound links to public explore lists; parse links/JSON from Cielo pages (likely app/login-gated). | Platform docs/marketing; list may require app login; sector is perps GMX. | Public article; app ToS. | Confirmed (no addresses in article) |
| 12 | GitHub repositories | `https://github.com/nvimts/awesome-solana-smart-money` (`chain_fm.md`, 600 addresses); `https://github.com/agentmila/solana-market-makers` (`entities.json`, `market_makers.csv`, `related_wallets.csv`; Wintermute/DWF/Jump addresses); `https://github.com/nirholas/kol-quest/blob/main/docs/scrapers.md` (KolScan leaderboard, Axiom, X, GMGN scrapers); `https://github.com/nirholas/scrape-smart-wallets`; `https://github.com/1f1n/Dragon`; `https://github.com/tmhassan/solana-tools`; `https://github.com/Frisbiz/solscope`; `https://github.com/nvaba/solana-token-top-traders`; `https://github.com/amibars/Smart_Money_Follower`; `https://github.com/Joederpz/smart-money-signals`; `https://github.com/no-limit-nodes/solana-copy-trading-bot`; `https://github.com/CabalSpy/cabalspy-js`; `https://github.com/vybenetwork/solana-top-traders-api` | CSV/JSON/markdown address lists; scraper docs reveal upstream endpoints (KolScan `POST /api/leaderboard`, Axiom pulse JSON, X GraphQL, GMGN API); entity lists (MMs, funds) from Nansen. | `raw.githubusercontent.com` fetch; parse CSV/JSON/MD; validate chain format; record commit/date/license; scrape upstream only within their ToS. | Unvetted user-generated repos; low-star repos may be stale/scam bait; Nansen-derived lists are point-in-time; scraper code may require keys/logins. | Public repos; MIT/common licenses; GitHub API rate limits (reach hit rate limit); no high-volume unauthenticated scraping. | Confirmed |
| 13 | GitHub gists / issues | Search `site:gist.github.com OR site:github.com/issues smart money wallet address solana list` returned only unrelated gists (program ID maps, seed words, company TSVs). Issues are mostly feature/bug discussions inside repos, not address lists. | None confirmed. | Search issue bodies/PRs for address regex in relevant repos (GMGN scrapers, copy-trade bots); parse comments. | `[HYPOTHESIS]` occasional lists inside issues of wallet-tracking repos; low yield. | GitHub API/ToS; rate limits. | Hypothesis / low-yield |
| 14 | Bilibili | `agent-reach bilibili search "聪明钱 跟单 钱包地址"`; `https://www.bilibili.com/video/BV155mpYUEaT` ("如何通过脚本批量获取solana链高胜率高盈利聪明钱跟踪交易", 2024-11-11); recommended `BV1DvSEYvELP` ("批量获取Solana链上聪明钱"); `BV1Ar421A7oe` (zkSdog, Python smart-money monitor) | Titles/descriptions describe scripts that fetch smart-money addresses; addresses likely shown in video screen/description or repo link, not in page text. | `agent-reach bilibili search/read/subtitle`; parse description/links; OCR frames; follow GitHub links. | Tutorial/affiliate content; scripts may use private/paid APIs; Chinese market memecoins; verify. | Public read via agent-reach; login only for higher-fidelity sessions (avoid); no write. | Confirmed (videos); addresses need OCR/links |
| 15 | Zhihu | `https://zhuanlan.zhihu.com/p/699489801` ("链上追踪5个 MEME 币聪明钱地址，跟单聪明钱该注意什么？"); `https://zhuanlan.zhihu.com/p/706415305`; `https://zhuanlan.zhihu.com/p/24257992562` | Search snippet of 699489801 includes full Solana address `2nU4GehM5FLtdZcx8BiAHgMFW6ziDJbtFmXsKiwkzUdP` (GME early buyer); article 24257992562 says track addresses from DEX leaderboards/community shares. | Search snippets/cached readers; direct fetch 403; regex addresses; OCR images. | Marketing/tutorial content; may cite old wallets; login wall for full content. | Public page blocked to fetch; respect Zhihu ToS; no login. | Snippet; fetch blocked |
| 16 | V2EX | `agent-reach v2ex node solana`; `https://www.v2ex.com/t/1169336` ("一个 Hyperliquid 自动化交易机器人 - 跟单 nof1 Deepseek") | Full EVM address `0xc20ac4dc4188660cbf555448af52694ca62b0734` (nof1 Alpha Arena DeepSeek public Hyperliquid address) + GitHub repo `picasso250/hyperliquid-bot`. t/1149483 has a user Solana wallet example. | v2ex API/node/topic HTML; regex 0x/base58; identify chain (Hyperliquid perp vs DEX spot). | Mostly perp/AI-agent copy bots, not spot DEX winners; low post volume on this topic. | V2EX public API/HTML; no login; rate-limit. | Confirmed |
| 17 | Xueqiu | `agent-reach xueqiu search "链上 聪明钱 钱包"` returned 0 items; web search results are stock/futures SMC ("Smart Money Concepts") articles, e.g. `https://xueqiu.com/9691004327/373715119` | No DEX wallet addresses found; content is equities/futures education. | Not useful for DEX addresses; keep out of ingest. | High false-positive keyword match ("聪明钱" = SMC trading concept). | Optional login; read-only. | No confirmed DEX source |
| 18 | Xiaohongshu | `agent-reach xiaohongshu search "聪明钱 钱包地址 solana"` → `UPSTREAM_BROKEN` (OpenCLI 403). Web search only returned user profiles, no note pages with addresses. | `[HYPOTHESIS]` screenshot/note-style wallet shares and copy-trade tutorials; usually login-gated. | If ever available: `agent-reach xiaohongshu search/read/comments`; OCR note images; regex addresses. | High promo risk, screenshot-only, hard to verify. | Login required (`agent-reach login xiaohongshu`), read-only; stopped on error, did not retry. | Blocked / login-gated |
| 19 | Chinese forums/articles (Soldev, jb51, BlockWeeks, Odaily/Followin, APM, CoinVado, TradeWiz) | `https://soldev.cn/topics/83` (smart-money monitor demo with `orcACRJY…TCc8`; sample owner `HRAWGWZ…XEBp`); `https://www.jb51.net/blockchain/941756.html` ("10大价值币建仓高手地址合集": full EVM addresses e.g. `0x84657b4C…82D7`, `0xD730cd62…A959`; cross-ref `941764.html` "10大Meme币PVP高手"); `https://blockweeks.com/view/219969` (26 Polymarket addresses, not spot DEX); `https://www.feixiaohao.com/news/13004095.html`; `https://apm.fun/zh-CN/blog/congmingqian-dizhi-shaixuan-gendan-7-zhibiao` | Soldev code directly discloses a monitored Solana address; jb51 lists full EVM addresses + Mest tracking links; others are method guides, not persistent lists. | Web fetch HTML; regex addresses; follow Mest/Nansen/Arkham links; OCR images. | Spam/SEO sites, article dates mixed (jb51 2026 article reuses 2024 addresses); some are prediction-market or CEX-flow wallets, not DEX spot. | Public pages; attribution; no scraping overload. | Confirmed |
| 20 | Binance Wallet trading competitions | `https://web3.binance.com/en/pnl-tc/szn5` (Season 5); `https://web3.binance.com/en/pnl-tc/campaign`; announcements `binance.com/en/support/announcement/...` | Public leaderboard renders rank, **truncated EVM addresses** (`0x53D...AbB`, `0x0c5...C26`, `0xB67...0d3`), X-linked names/handles, realized PnL; rules mention public review period and leaderboard. | Page is JS-rendered; capture leaderboard API responses (read-only) or parse rendered HTML; shortened addresses need on-chain/API resolution; read official rules for eligibility. | Competition PnL can be inflated by launchpad tokens/wash patterns; disqualified users may remain in snapshot; address truncation. | Public view; login required to participate; ToS prohibits tampering; read-only; no bulk scraping without API. | Confirmed |
| 21 | OKX copy-trade leaderboard + Boost competitions | `https://web3.okx.com/copy-trade/leaderboard/solana`; `https://web3.okx.com/boost/trading-competition/solanaeco` | Copy-trade leaderboard (Solana/BNB/Elysium) shows visible names + **full wallet addresses inside portfolio links** (`https://web3.okx.com/portfolio/<addr>/analysis?...`), 7D PnL, profit rate, win rate, avg buy, volume, tx count; categories Sniper/DEV/Fresh/Pump Smart Money/Influencers/FOMO/GMGN/Pump. Boost competition leaderboard was empty/JS-rendered ("Event ended"). | Fetch public page with markdown/content negotiation (worked); extract `/portfolio/<addr>/` links; regex; note category/timeframe/chain. | Vendor-curated "smart money" tags; PnL/PnL% definitions vary; leaderboard can include bots/snipers; competition rules exclude wash/hedging but enforcement unknown. | Public view; registration/login to trade/compete; no write; OKX ToS. | Confirmed (leaderboard); competition page empty when read |
| 22 | DEX perps / DEX competition leaderboards | `https://risescreener.com/events` (RISEx perps competitions) | Live + 19 past competitions list **full EVM addresses** in `/address/0x...` links with trader names, ROI, volume, PnL; winners table. Data from RISEx API/RiseScan/Dune. | Parse events HTML; regex 0x40; keep competition metadata; also read `/traders` leaderboard. | Perps competition winners, not necessarily spot DEX traders; high-volume airdrop farmers; small trader counts in some events. | Public read-only; unofficial site; respect ToS/rate limits. | Confirmed (perps, not spot DEX) |
| 23 | Dune dashboards / queries | `https://dune.com/andrewmatic/top-dex-wallets-across-chains`; `https://dune.com/muurtorr/top-100-solana-traders`; `https://dune.com/sliceanalytics/solana-copy-trade-wallet-leaderboards-v2`; `https://dune.com/kingmgugga/solana-copy-trade-wallet-leaderboards`; `https://dune.com/mr_vutter/top-solana-wallets-leaderboard`; `https://dune.com/tonbra01/solana-memecoin-profitable-traders`; `https://dune.com/0xverin/solana-top-traders`; `https://dune.com/queries/8623408` (EVM Alpha Wallets, dashboard `/dekuu36/alpha-wallets`); query `https://dune.com/queries/5295032` (GMGN Traders Leaderboard) | Query SQL is publicly readable (e.g. 8623408 ranks EVM wallets by realized ROI, excludes pre-window bags, flags wallets selling more supply than bought); dashboard result tables require JS/login or Dune API/CSV export. | Use Dune API key or dashboard CSV export for results; or port public SQL to own DB (note Dune uses `dex.trades`, `dex_solana.trades`, custom tables/balances). | SQL definitions differ (volume vs PnL, lookback windows, includes/excludes); some tables depend on uploader-maintained snapshots; airdrop/wash artifacts; stale params. | Public dashboards; query execution/export may need Dune account/API key; respect Dune ToS and rate limits. | Confirmed (metadata/SQL); result rows login/API-gated |
| 24 | GMGN / copy-trade rank communities | `https://gmgn.ai/rank` ("Smart Money Wallet Rankings"); `https://thrive.fi/leaderboards/gmgn`; `https://kol.quest/gmgn-sol` (search snippet: 693 smart money wallets with Export/Share; direct fetch 503); `https://web3.okx.com/copy-trade/leaderboard/solana`; `https://apify.com/maximedupre/gmgn-copytrade-wallet-scraper` | GMGN rank lists smart money/KOL/sniper wallets; KolQuest mirrors 693 wallets; Thrive mirrors GMGN-fee-paying Solana swaps; community scrapers export JSON/CSV. | Use public pages/APIs via browser network capture only if allowed; official APIs where possible; parse exported CSV/JSON; regex/normalize. | Platform labels are proprietary/opaque; "smart money" tags include traders who paid GMGN fee; may include bots/snipers; ToS may prohibit scraping (GMGN Cloudflare). | Public pages; Cloudflare/login walls; no login automation; scrapers may violate ToS — prefer manual/export. | Confirmed (rank pages); KolQuest fetch 503 |
| 25 | KolScan / fomo / DexTrading / copyfomo / Cielo / Jupiter / Nansen / DeBank | `https://kolscan.io/leaderboard` (full addresses in `/account/<addr>` links, PnL in SOL, daily/weekly/monthly); `https://fomoapi.io/top100` (2026-09-09 snapshot, 99/100 resolved wallets, copy buttons/CSV, API with free key); `https://www.copyfomo.com/traders` (1015 profiles; **does not publish addresses** on page, gives them in Telegram bot; site is copy-tool vendor); `https://dextrading.com/academy/solana-copy-trading-backtest-top-wallets` (10 full Solana addresses + PnL + copy backtest; vendor); `https://docs.cielo.finance/wallet-tracking/discovery/wallet-discovery` (Wallet Discovery tags, verified wallets, 1d/7d/30d filters); `https://docs.jup.ag/user-docs/trade/spot/smart-money` (jup.ag/spot/top-traders, shortened address + copy button, Follow); `https://debank.com/ranking/dex` (JS app; summary only); `https://www.solanatracker.io/wallet`, `https://dexrabbit.bitquery.io/solana/traders` (403), `https://mememoves.com/`, `https://codexai.network/smart-wallets/`, `https://trenchscope.live/` | KolScan HTML has full addresses in account URLs; fomoapi top100 shows truncated addresses in visible table but explicit full-address copy/CSV/API (example JSON shows `2heJbC32…DogF` / `0x0a6ebed…119e`); DexTrading article contains full addresses; Nansen blog full addresses; DeBank/DEXTools etc. JS-gated. | KolScan: regex `/account/<addr>`; fomoapi: use CSV/copy/API; copyfomo: on-chain matching or bot (requires Telegram interaction — avoid); Cielo/Jupiter/DeBank: official API/public JSON if permitted; regex + validation. | Vendor incentives (copy-trade tools rank wallets to drive signups); fomo PnL is source-reported/unrealized-heavy (copyfomo notes one profile had $572k unrealized vs $29.2k realized); backtests show 8/10 top-wallet copies lost money; KolScan is KOL-focused, not all traders. | Public pages; app login/API keys for some; vendor ToS; no credential sharing; read-only. | Confirmed |

---

## 2. Example query strings (confirmed effective in this session)

### X / Twitter (search-engine side; X in-site search blocked)
```
site:x.com "smart money" DEX wallet address thread top trader
site:x.com lookonchain "Address:" solana
site:x.com "ai_9684xtpa" wallet address
site:x.com ("smart money" OR "top trader") (solana OR base) ("wallet" OR "address")
```
Also follow mirrors: `lookonchain.com/articles`, `threadreaderapp.com/thread/<id>`, `en.rattibha.com/thread/<id>` (rattibha returned 403 here).

### Reddit
```
site:reddit.com/r/copy_trade "Profitable Solana Wallets for Copy Trading"
site:reddit.com/r/solana "copy trading" "wallet address"
site:reddit.com/r/solana "99% win rate" wallet
```
Direct: `https://www.reddit.com/r/copy_trade/` and `https://www.reddit.com/r/solana/` (read via Redlib mirror when API unavailable).

### Telegram
```
site:t.me/s "smart money" solana wallet
site:t.me/s "whale" solana wallet
site:t.me "copy trade" solana "wallet address"
```
Preview pattern: `https://t.me/s/<channel>`; channel post/file links `https://t.me/<channel>/<id>`.

### Discord
```
site:disboard.org "smart money" solana
site:top.gg/discord "wallet tracker" solana
```
Only server metadata is indexed; message content is login-gated.

### GitHub
```
github "awesome-solana-smart-money"
github "smart money" wallets csv json solana
github "top traders" solana "wallet" json
github "GMGN" "smart money" scraper
```
Prefer `raw.githubusercontent.com/<owner>/<repo>/<branch>/<file>`.

### YouTube / Farcaster
```
agent-reach youtube search "copy trade smart money wallets solana"
agent-reach youtube search "find profitable solana wallets"
site:farcaster.xyz "smart money" wallet address solana
```

### Chinese platforms
```
聪明钱 地址 Solana 跟单
聪明钱 批量 导出 钱包地址
site:bilibili.com 聪明钱 跟单 钱包地址   (agent-reach bilibili search works)
site:zhihu.com 聪明钱 地址 solana
site:v2ex.com 跟单 地址 Hyperliquid
site:xiaohongshu.com 聪明钱 钱包 地址 solana
小红书 聪明钱 钱包地址 跟单 教程
site:xueqiu.com 链上 聪明钱 钱包
```

### Competitions / leaderboards / Dune
```
Dune dashboard top DEX traders leaderboard wallet addresses solana ethereum
solana copy-trade wallet leaderboard Dune
GMGN smart money wallet leaderboard copy trading
"trading competition" winners wallet addresses solana OR base OR bnb leaderboard
site:dune.com "top traders" solana
```

---

## 3. Extraction and normalization strategy

1. **Collect raw artifacts with provenance.** For each candidate store: `platform`, `source_url`, `retrieved_at`, `author/handle`, `claim` (claimed PnL/win rate/volume/timeframe), `raw_snippet`, `extraction_method` (`text_regex`, `link_param`, `table`, `api`, `ocr`, `rpc_resolution`), `confidence`.
2. **Address formats.**
   - EVM: `\b0x[0-9a-fA-F]{40}\b`; normalize to lowercase for storage, keep original checksum optionally; validate EIP-55 if mixed case.
   - Solana: `\b[1-9A-HJ-NP-Za-km-z]{32,44}\b`; base58-decode to exactly 32 bytes; keep case (case-sensitive); reject invalid length/base58. Do not confuse token mints with wallet owners — check account owner/role (system wallet vs program/token account).
   - `.eth` / `.sol` names: resolve through ENS/SNS or the platform's profiler link; never store name as address.
3. **Never expand truncated addresses by guessing.** `0x53D...AbB`, `GZetT…1J2vq`, `9vKQK` must be resolved from linked explorer/API or discarded; store as `unresolved` with URL.
4. **Extract addresses from links as well as text.** Observed patterns: `solscan.io/account/<addr>`, `solscan.io/tx/<sig>`, `web3.okx.com/portfolio/<addr>/...`, `kolscan.io/account/<addr>`, `risescreener.com/address/<addr>`, `app.nansen.ai/profiler?address=<addr>`, `dextrading.com/wallet/<addr>/solana`, `dexcheck.ai/app/wallet-analyzer/<addr>`. For tx links on EVM/Solana, resolve transaction sender/participants via RPC/explorer.
5. **Parse tables and inline code.** Reddit r/copy_trade tables, fomoapi tables, Telegram backtick token mints, article tables are high-yield structured formats.
6. **OCR only where required.** X/Medium/Zhihu/YouTube/Bilibili screenshots and thumbnails: OCR then regex, but mark `confidence=low` and never trust without on-chain check.
7. **Dedup and cluster.** Primary key `(chain, normalized_address)`. Keep multiple source sightings as corroboration. Cluster related wallets via shared funder / transfer graph (helps identify copy-trade farms and sybils).
8. **Refresh policy.** Leaderboards change fast (Cielo states ~10 min update; GMGN/Dune rolling windows). Snapshot each pull; treat ranking as time-bound. Prefer API/CSV export over scraping.

---

## 4. Recommended verification checks before trusting any address

Every address from social/community sources should be treated as a **candidate**, never as truth. Minimum checks:

1. **Existence and type.** EVM: `eth_getCode(addr) == 0x` (EOA) unless intended contract/smart-account; check nonce/balance. Solana: account exists, owned by System Program (wallet) or recognized multisig; not a program/token mint/ATA.
2. **Real DEX swap history.** Recompute activity from chain data (Blockscout/RPC/Solana public RPC — already used by this repo). Confirm actual swaps on DEX pools in the claimed window. Exclude plain transfers, bridge txs, airdrops, CEX deposits/withdrawals, wraps/unwraps, internal transfers, failed txs.
3. **Recompute metrics, not screenshot values.** Compute realized PnL, win rate, volume (single-sided gross convention), median buy size, hold time, first/last trade. Compare against the claimed numbers; store delta.
4. **Bot / MEV classification.** High tx count, Jito/MEV bundles, sandwich patterns, constant-size rapid round trips, one router/program method → likely bot/MEV (e.g. Reddit 1gyehdz sandwich bot). Decide whether "copyable".
5. **Wash trading / farming detection.** Self-trades, round trips in seconds, repeated token buys/sells by same wallet or cluster, token supply sold exceeding bought (Dune query 8623408 flag), farming windows (<60s), liquidity adds/removes. Check r/copy_trade "farming ratio" and Dune "hide_investigate" flag.
6. **Token identity integrity.** Match by contract/mint address, never ticker/name; beware lookalike tokens (`Kimchi`/`DCITY`/`DACITY` examples in DexTrading backtest) and launchpad honeypots.
7. **Wallet age, funding, clusters.** First activity date, funder (CEX/exchange hot wallet, fresh wallet, shared funder across many "smart money" wallets), related wallets (`related_wallets.csv` style), contract/smart-account ownership. Fresh wallets with huge PnL are often insider/launch bots.
8. **Cross-source corroboration.** Require ≥2 independent signals: e.g., leaderboard + explorer-recomputed trades + second community mention. Resolve social-identity bindings (GMGN verified X link, Nansen entity label) before attributing a KOL.
9. **Copy feasibility sanity check.** Liquidity floor of pools traded, price impact of leader's own buy, median ticket vs your size, latency, sells that are transfers to other wallets rather than market sells, unrealized vs realized PnL. (DexTrading's 7-day replay: 8/10 top-wallet copies lost money; copyfomo notes unrealized-heavy leaderboards.)
10. **Scam / promotion screen.** Check for affiliate links, paid signal groups, referral codes, "secret bot" sales, newly created tokens shilled by the same cluster, shorteners/lookalike domains. Never connect a wallet, sign, or send funds while researching.
11. **Recency and delisting.** Re-pull leaderboard/current activity; wallets go dormant or change behavior; airdrop-farmed history is not repeatable.

---

## 5. Legal, ToS and read-only constraints

- **Read-only only**: search, fetch public pages/APIs, parse. No posts, replies, DMs, likes, joins, subscriptions, wallet connections, or trades.
- **No login / no credential handling**: stop on `NEED_LOGIN`, `RATE_LIMITED`, `PLATFORM_BLOCKED`, `BUSY`; do not switch accounts, backends, or browsers to bypass.
- **Platform ToS**: X/Twitter prohibits unauthenticated scraping at scale — use public web/search or official API; Reddit use API/Redlib respecting rate limits; Discord self-bot/scraping violates ToS (only public metadata, or authorized API); Telegram public `/s/` preview is okay at modest rate, no joining/login automation; YouTube use metadata/subtitles via yt-dlp/agent-reach, no bulk downloads; GitHub API rate limits; Dune/OKX/Cielo/GMGN have their own terms and may prohibit automated extraction — prefer public pages, CSV export, or official APIs.
- **Copyright/attribution**: keep source URL/author/date; respect repo licenses (e.g., MIT in `awesome-solana-smart-money`, `solana-market-makers`); do not republish gated/paid content.
- **Privacy/data protection**: wallet addresses are public on-chain facts, but linking addresses to social handles/real identities is personal data in some jurisdictions (GDPR/UK GDPR etc.). Store only what is needed for research; avoid doxxing, harassment, or redistribution of personal profiles; honor deletion requests where applicable.
- **Financial/consumer harm**: never copy-trade or act on rankings blindly; label all PnL claims as unverified; disclose that social posts may be paid promotions or scams; include the verification checks above before any downstream ranking.
