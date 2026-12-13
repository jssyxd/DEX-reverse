# DEX-reverse: Research Thread, Design Record & Implementation Trace

## 1. Origin & Research Philosophy
Inspired by [@MrRakun35](https://x.com/MrRakun35/status/2131369628773347546):
- Instead of building a trading strategy blindly from zero, mine transparent on-chain DEX leaderboards to identify consistently profitable systematic bots, dissect their execution flow and behavioral fingerprints, and replicate the underlying logic in the appropriate frequency tier.
- **Scope Constraints**:
  - Focus on **Mainstream assets** (`BTC`, `ETH`, `SOL`, `HYPE`, `ZEC`, `BNB`), **HIP-3 builder perpetuals** (`xyz:XYZ100`, `xyz:SILVER`, `flx:GOLD`), and **RWA** (`PAXG`, `USDY`), excluding meme/pump.fun noise.
  - Strictly **no-login / zero-paid-wall data sources** (Hyperliquid public Leaderboard + Info API, plus optional Birdeye Free API key via server environment variable).

---

## 2. Three-Step Execution Path Verified in Sandbox

### Step 1: Bulk Address Discovery
- Endpoint: `GET https://stats-data.hyperliquid.xyz/Mainnet/leaderboard`
- Returns `leaderboardRows` (~47,913 accounts) with `day`, `week`, `month`, and `allTime` PnL, ROI, and Volume without authentication.
- HIP-3 market discovery: `POST https://api.hyperliquid.xyz/info` with `{"type": "perpDexs"}` returns active builder-deployed perpetual DEX namespaces (`xyz`, `flx`, `vntl`, `hyna`, `km`, etc.).

### Step 2: Tick-Level Fill Retrieval & Normalization
- Endpoint: `POST https://api.hyperliquid.xyz/info` with `{"type": "userFills", "user": "<address>", "aggregateByTime": false}`.
- Returns up to 2,000 most recent fills per wallet, including:
  - `coin` (e.g. `BTC`, `xyz:XYZ100`, `@107`)
  - `oid` (Order ID), `cloid` (Client Order ID), `twapId`, `crossed` (Taker = `true`, Maker = `false`), `closedPnl`, `fee`, `time`.
- **Rate-Limit Engineering**: Bulk scanning triggers HTTP `429` above ~3–4 req/sec; `fetchers.py` and `server.ts` enforce `350–400ms` pacing plus exponential backoff retries (`1.5s`, `3s`, `6s`).

### Step 3: Behavioral Feature Engineering & Pitfalls Solved
1. **OID Order-Level Aggregation (Crucial Fix)**:
   - *Initial failure*: Wallet `0x15a4f009bb324a3fb9e36137136b201e3fe0dfdb` returned 2,000 fills in short bursts, initially resembling high-frequency bursts.
   - *Root cause*: One single manual whale order sweeping 100 orderbook levels produces 100 `userFills` sharing the same `oid` and millisecond timestamp.
   - *Fix*: `group_orders_by_oid` collapses multi-fill sweeps into single logical orders before calculating `orders_per_hour`, `inter_trade_cv`, and `size_cv`. That revealed `0x15a4...dfdb` placed only **20 orders over 1,016 hours** (`Bot = 0.00`, Human).
2. **Bot vs Human Signals**:
   - `cloid_ratio` (100% programmatic `cloid` flags API automation immediately).
   - `orders_per_hour` / `orders_per_day` & `sub_5s_burst_ratio`.
   - `active_hours_entropy` (24h UTC distribution) & `weekend_ratio`.
   - `maker_ratio` & `twap_ratio`.
3. **Window Truncation Caveat**:
   - Because `userFills` caps at 2,000 fills, active HFT bots exhaust 2,000 fills within 2.8–3.8 hours, artificially lowering their 24h UTC entropy. Scoring compensates by weighting `orders_per_hour` + `cloid_ratio`, and for deeper historical coverage on MFT targets `userFillsByTime` can paginate across multi-day ranges.

---

## 3. Frequency Tier Classification (Prioritizing MFT)

| Tier | Rule (`orders_per_day` / Horizon) | Strategy Archetype | Individual Quant Viability |
| :--- | :--- | :--- | :--- |
| **UHFT** | `>= 100,000/day` or `<0.8s` median | Colocated market making / latency arb | Not viable individually |
| **HFT** | `2,000 – 100,000/day` | Cross-exchange arb, rebate MM, OFI | Requires rebates & low-latency infra |
| **MFT** | **`20 – 2,000/day`** (or `>=12/day` & `<=24h` hold) | **Stat-arb, intraday momentum/reversion, 1m–4h signals, TWAP/VWAP** | **Primary target for reverse-engineering** |
| **LFT** | `< 20/day` | Macro trend, funding carry, multi-day swings | Secondary target (low sample density) |

---

## 4. Sandbox Experiment Snapshot (Real Hyperliquid Mainnet Addresses)

| Address | Label | Freq Tier | Orders/Day | Bot Score | Quality | Sampled Top Assets |
| :--- | :--- | :--- | ---: | ---: | ---: | :--- |
| `0x5b5d51203a0f9079f8aeb098a6523a13f298c060` | Mixed | **MFT** | 1,179 | 0.46 | 71.8 | `XMR`, `PURR`, `PURR/USDC` |
| `0x45d26f28196d226497130c4bac709d808fed4029` | Human | **MFT** | 132 | 0.18 | 83.1 | `BTC`, `@107`, `DOGE` |
| `0x7fdafde5cfb5465924316eced2d3715494c517d1` | Bot | **HFT** | 7,752 | 0.80 | 82.8 | `BTC`, `SOL`, `HYPE` |
| `0xdf954bbe619273a56e0cfa90dad8382195dc7d72` | Bot | **HFT** | 13,965 | 0.70 | 86.7 | `ETH`, `ZEC`, `CFX` |
| `0x15a4f009bb324a3fb9e36137136b201e3fe0dfdb` | Human | **LFT** | 0 | 0.00 | 42.5 | `ETH`, `xyz:XYZ100` (HIP-3), `BTC` |
| `0x87f9cd15f5050a9283b8896300f7c8cf69ece2cf` | Mixed | **LFT** | 1 | 0.52 | 82.4 | `BTC` |

---

## 5. Next Research Roadmap (MFT Deep Dive)
1. Paginate `userFillsByTime` over 14–30 days for `MFT` (`bot` / `mixed`) wallets so `2,000`-fill caps don't clip multi-day strategies.
2. Reconstruct entry/exit trade episodes (`open -> scale -> close`) paired with 1m/5m/1h candle context and funding-rate timestamps to reverse-engineer MFT alpha triggers.
3. Backtest extracted MFT entry/exit rules against transaction costs + Hyperliquid taker/maker fee schedules.
