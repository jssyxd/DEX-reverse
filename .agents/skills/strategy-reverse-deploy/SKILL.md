---
name: strategy-reverse-deploy
description: Deploy the open-source strategy reverse-engineering projects (0xArchive, Model-Trader, hftbacktest, vectorbt, nautilus_trader) and run their keyless smoke tests. Use when setting up these tools on this machine or checking which of them still needs a key.
---

# Strategy reverse-engineering tools

Open-source projects for reverse-engineering a trading strategy from its trade
record, and for backtesting the reconstructed rules. The resource survey lives
in `research/strategy-reverse-engineering.md`.

## Deployment location

All repos and venvs live in WSL under `/home/da/projects/`. Run WSL commands
from Windows with `wsl -e bash -lc '<command>'`.

## What is deployed, keyless

| Project | Install | Smoke test |
|---|---|---|
| 0xarchive-backtest | `pip install "0xarchive-backtest[curated]"` in a venv | the `hyperliquid-queue-replay` bundled suite, 16/16 offline tests |
| model-trader | `pip install -e .` | `import model_trader` then the scaffold CLI; default flow is keyless |
| hftbacktest | `pip install -e ./py-hftbacktest` (Rust compile) | `import hftbacktest` |
| vectorbt | `pip install -e .` | `import vectorbt`; downloads bars via Yahoo keylessly |
| nautilus_trader | already on Windows python, 1.219.0 | `tools/nautilus-parquet-smoke.py` builds TradeTicks from `W:/database` Parquet |

Note `0xarchive-quant` itself is a Claude Code plugin repo, not a Python
package. The engine is the `0xarchive-backtest` PyPI wheel; its `0xbt` CLI
runs without a key.

## Sample data

The 0xArchive sample downloads from HuggingFace
`0xArchive/hyperliquid-lighter-market-data-sample`: 334 files, 328 Parquet,
33,932,823 rows across hyperliquid, hyperliquid_hip3, and lighter. The live
`queue_replay.py` needs `OXARCHIVE_API_KEY`; the offline fixtures do not.

`W:/database` holds a governed lake of crypto HFT data: 4335 Parquet files of
Binance-style orderbook increments and trades, schema named
`orderbook_governed.parquet` and `trades_governed.parquet` per symbol.

## Still needs a credential

- `OXARCHIVE_API_KEY` for fresh 0xArchive market data.
- A LiteLLM proxy key and base URL for RD-Agent's embedding model, if the full
  fin_quant run is wanted. See the `rdagent-wsl` skill.
- Hyperliquid `api_private_key` and `wallet_address` only for model-trader's
  live executor, not paper trading.
