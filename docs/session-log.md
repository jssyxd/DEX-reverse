# Session log

Conversation turns for the project-deployment work. One entry per turn, newest
last. Kept in the repo so the deployment history is auditable.

## 2026-12-15 deployment wave

Goal: try the reverse-engineering projects from the prior research. Deploy
them, pull sample data, and report what resources are still missing.

Findings this turn:

- `herdr-dispatch` is unavailable. Doctor returns `HERDR_ENV!=1`, so the
  captain pane is not a Herdr pane. Fan-out used the local task tool instead.
- WSL Ubuntu-24.04 has RD-Agent 1.0.0, Qlib 0.9.7 with data already downloaded
  under `~/.qlib/qlib_data/cn_data`, and Docker 29.1.3. A prior crypto factor
  run exists under `~/rdagent-crypto` and used `openai/deepseek-flash` plus a
  LiteLLM proxy embedding model, so RD-Agent has run before.
- The DeepSeek key is not currently in the WSL or Windows environment and no
  `.env` file carries it. `rdagent health_check` fails with an unbound
  `embedding_model` for exactly that reason. The key must be re-supplied before
  the RD-Agent smoke test can run.
- `nautilus_trader` 1.219.0 is installed on Windows, not in WSL. `W:/database`
  holds 4335 Parquet files: a governed lake of crypto HFT trades and orderbook
  snapshots. A smoke test built 5 `TradeTick` objects from the AKE-USDT-SWAP
  trades Parquet (130579 rows) and counted the orderbook events (505940 rows,
  800 snapshots plus 505140 updates). Script at
  `tools/nautilus-parquet-smoke.py`.
- HuggingFace sample and the four project deployments are running in parallel
  workers; results append to this log when they land.

## 2026-12-15 deployment results

Everything keyless succeeded. One key is still missing.

- 0xArchive sample. The HuggingFace dataset downloaded in full into
  `/home/da/projects/archive-sample`: 334 files, 328 Parquet, 33,932,823 rows
  across hyperliquid, hyperliquid_hip3, and lighter. The
  `0xarchive-backtest[curated]` v0.3.2 wheel installs into a venv, and the
  bundled `hyperliquid-queue-replay` offline suite passes 16/16 tests. The
  live path stops with `Set OXARCHIVE_API_KEY to fetch an uncached page`, which
  is the expected key gate.
- Deployments, all into `/home/da/projects` and all keyless:
  - `0xarchive-quant` is a Claude Code plugin repo, not a Python package; the
    engine is the `0xarchive-backtest` PyPI wheel, and its `0xbt` CLI runs.
  - `model-trader` v0.1.0 installs and its scaffold CLI verifies.
  - `hftbacktest` v2.4.4 installs after a Rust compile and imports.
  - `vectorbt` v1.2.2 installs and imports.
- Remaining gap. RD-Agent is installed and has run before, but the DeepSeek
  key is not present in any environment or `.env` file on either side. The
  user must re-supply `DEEPSEEK_API_KEY` (and the LiteLLM proxy key for the
  embedding model) to run the RD-Agent smoke test.
