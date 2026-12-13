# DEX-reverse: On-Chain Mainstream, HIP-3 & RWA Behavioral Screening Engine

> **Reverse-engineering profitable DEX strategies from public on-chain leaderboards — filtering out discretionary humans and unreplicable HFT/UHFT bots to isolate Mid-Frequency Trading (MFT) strategies.**

---

## 1. Core Pipeline (Three-Stage Architecture)

1. **Address Discovery (`fetchers.py` / `server.ts`)**
   - Polls Hyperliquid's no-auth public leaderboard (`https://stats-data.hyperliquid.xyz/Mainnet/leaderboard`) across `day`, `week`, and `month` windows (~47,900+ active wallets).
   - Queries `POST https://api.hyperliquid.xyz/info` (`type: "perpDexs"`) to track builder-deployed **HIP-3** markets (e.g., `xyz:XYZ100`, `xyz:AAPL`, `xyz:SILVER`, `flx:GOLD`) and RWA assets.
   - Optional Solana mainstream/RWA token discovery (`WSOL`, `WBTC`, `WETH`, `USDY`) via Birdeye Free API (`BIRDEYE_API_KEY`).

2. **Tick-Level Trade & Order Extraction (`userFills` + `oid` Aggregation)**
   - Pulls up to 2,000 recent fills per address via `POST /info {"type": "userFills", "user": "0x...", "aggregateByTime": false}`.
   - **Critical Normalization**: A single large manual market order sweeping 50 orderbook levels emits 50 fills sharing the same `oid` (order ID) at the same millisecond. Aggregating fills by `oid` before computing timing/sizing distributions prevents large discretionary whales from being misclassified as HFT bots.

3. **Behavioral Classification & Frequency Tiering (`features.py` / `src/engine/behavior.ts`)**
   - **Human vs Bot (`BotProbability`, 0–1)**:
     - `cloid_ratio`: Client Order ID presence (strong programmatic API indicator).
     - `orders_per_hour` & `sub_5s_burst_ratio`: Order-level throughput & rapid bursts.
     - `inter_trade_cv`: Coefficient of variation of inter-order intervals.
     - `size_cv`: Order notional regularity.
     - `active_hours_entropy`: 24-hour UTC circadian Shannon entropy.
     - `maker_ratio`, `twap_ratio`, `weekend_ratio`.
   - **Frequency Tiering (`UHFT` / `HFT` / `MFT` / `LFT`)**:

| Frequency Tier | Avg Orders / Day | Typical Hold Horizon | Infrastructure Requirement & Priority |
| :--- | :--- | :--- | :--- |
| **UHFT** | `>= 100,000` (or `<0.8s` median) | Nanoseconds – ms | FPGA / colocation. **Exclude.** |
| **HFT** | `2,000 – 100,000` | Seconds – minutes | Maker rebates, ultra-low latency. **Secondary.** |
| **MFT (Priority)** | **`20 – 2,000`** | **Minutes – 1 day (Intraday)** | **Stat-arb, intraday momentum/reversion, VWAP/TWAP. Replicable.** |
| **LFT** | `< 20` | Days – months | Cross-sectional / macro / funding carry. |

---

## 2. Project Structure

```text
├── python_engine/
│   ├── models.py          # Phase 1 dataclasses + SQLite persistence schema
│   ├── features.py        # OID aggregation, behavioral features, frequency tiering
│   ├── fetchers.py        # Hyperliquid no-auth client (429 backoff) + Birdeye client
│   └── run_experiment.py  # Sandbox 5+ wallet screening experiment runner
├── src/
│   ├── engine/            # TypeScript parity implementation + node:test unit tests
│   ├── components/        # React Screening, Inspector, Discovery, Blueprints views
│   └── App.tsx            # Full-stack workbench shell
├── server.ts              # Express API + Vite middleware + CSV/JSON export
├── data/
│   ├── wallets.db         # Local SQLite database
│   └── experiment_wallets.json
└── docs/
    └── CONVERSATION_AND_METHODOLOGY.md
```

---

## 3. Running Locally

### Python CLI Experiment (Zero External Dependencies, Python 3.11+)
```bash
PYTHONPATH=python_engine python3 python_engine/run_experiment.py
```

### Full-Stack Web Workbench (Node 20+ / npm)
```bash
npm install
npm run dev
# Open http://localhost:3000
```

### Unit Tests
```bash
npx --yes tsx --test src/engine/behavior.test.ts
```
