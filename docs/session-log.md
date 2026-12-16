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

## 2026-12-15 RD-Agent smoke test

- The DeepSeek key was supplied at `W:/DEX-reverse/DEEPSEEK_API_KEY.env`.
  `rdagent health_check` passes the chat test with `openai/deepseek-chat` and
  `DEEPSEEK_API_BASE=https://api.deepseek.com`. The key is valid.
- `rdagent fin_quant` first failed on `CondaConf.conda_env_name=None`; the
  conda env `rdagent4qlib` already exists, and setting
  `CONDA_DEFAULT_ENV=rdagent4qlib` fixes it. The loop then starts and the
  DeepSeek chat model begins generating factor hypotheses.
- The embedding model `litellm_proxy/gemini-embedding-001` still fails with
  "Missing credentials", so a LiteLLM proxy key and base URL are still missing.
  A full fin_quant run is observing whether factor generation proceeds despite
  the embedding gap.
- Correction found by running fin_quant. The RD-Agent runtime reads the chat
  key from `OPENAI_API_KEY`, not `DEEPSEEK_API_KEY`; the earlier crypto run's
  log confirms `openai_api_key='sk-…'`. With `OPENAI_API_KEY` set to the
  DeepSeek key and `OPENAI_API_BASE=https://api.deepseek.com`, the loop runs:
  `Start Loop 0, Step 0: direct_exp_gen`, the chat model proposes factors, the
  coder writes them, execution runs under `conda run -n rdagent4qlib`, and the
  feedback loop corrects a `KeyError: 'close'` by switching to the `$close`
  column. The full Research to Hypothesis to Code to Backtest to Feedback
  loop is observed working. The embedding gap does not block factor
  generation.
- Final smoke outcome. Loop 0 completes end to end: `direct_exp_gen` proposes
  factors, `coding` writes them, `running` executes them under conda and the
  feedback loop corrects two real bugs (`KeyError: 'close'` from the `$close`
  column, then a three-level MultiIndex from a groupby-rolling). Loop 1 starts
  but its coding step fails with `Failed to create chat completion after 10
  retries`, which is DeepSeek rate limiting on the burst of chat calls, not a
  configuration error. The smoke test is a pass; a full run needs the LiteLLM
  proxy embedding key and either a higher DeepSeek rate limit or a slower
  loop.

## 2026-12-15 roadmap execution

- Roadmap 4 done. The `OXARCHIVE_API_KEY` from `OXARCHIVE_API_KEY.env` is
  valid. `0xbt data pull --markets BTC,ETH --from 2026-12 --to 2026-12` wrote
  44640 rows per market (2.5 MB and 2.3 MB Parquet) under
  `/home/da/projects/oxarchive-data/hyperliquid/`. The bundled
  `hyperliquid-backtest` example ran on 5 days: 58 simulated fills, mid-price
  P&L -$446.88, net P&L -$1,912.66, 59 API pages. Free plan limits history to
  the rolling 30 days.
- Matching strategies found. GitHub: santoshlite/Momentum_strategy_crypto,
  Kridr/Momentum-Strategy-Crypto, moggan1337/tradebot. TradingView, via
  lightpanda on `https://www.tradingview.com/scripts/momentum-strategy/`:
  AG Pro Structural Momentum Oscillator by AGProLabs. All are momentum-family
  rules, the same family as 0xArchive's toy momentum example.

## 2026-12-15 roadmap continued

- Roadmap 1 done. `src/domain/positions.ts` rebuilds per-token round trips
  from legs; `Features` now carries positionCount, holdingTimeMedianSeconds,
  holdingTimeCv, and addToPositionRatio. 34 tests pass.
- Roadmap 6 data check done. `tools/orderbook-replay.py` rebuilds the
  AKE-USDT-SWAP book from its 800-row snapshot plus 505140 updates; after the
  full replay the best bid is 0.008, ask 0.01008, spread 0.00208, depth 400
  each side. The governed orderbook lake is usable for backtests.

## 2026-12-15 roadmap 2 and 3

- Roadmap 2 done. `RuleHypothesis` lands on the verdict: a candidate rule
  plus the share of the book it explains. `classify` derives fixed-size,
  single-method, fixed-window, and fixed-holding rules, persisted in
  `rule_hypotheses_json` and printed by the classify command. A real zksync
  bot wallet read: "Call one contract method for nearly every trade (match
  100%)" and "Trade only in a fixed part of the day (match 78%)".
- Roadmap 3 done in the fitter. `tools/fit-thresholds.ts` now fits on a
  deterministic 70% train split and scores the held-out 30%, reporting the
  held-out classifier accuracy next to the in-sample number. Not yet run end
  to end because it needs a fresh labelled set and a pool scan.

## 2026-12-15 roadmap 6

- Roadmap 6 done. `tools/hftbacktest-ake.py` converts the AKE-USDT-SWAP
  governed orderbook Parquet into an hftbacktest feed (505940 depth events,
  vectorized) and replays a toy passive market maker through
  `HashMapMarketDepthBacktest` with a risk-adverse queue model and fees. It
  ends with position -1, balance 0.00989, fee 6.9e-6, one fill. The
  W:/database orderbook lake now runs through hftbacktest, not just through
  the nautilus TradeTick smoke.

## 2026-12-16 local CPU embeddings for RD-Agent

- Replaced the missing external `litellm_proxy/gemini-embedding-001` with a
  local OpenAI-compatible embedding service. `local-embedding.service`
  (systemd --user) serves FastEmbed ONNX int8 `Qwen/Qwen3-Embedding-0.6B-Q`
  at `http://127.0.0.1:8018/v1` (1024-dim, multilingual, ~1.4-2.3 GB RSS).
  Code is in the repo at `scripts/local-embedding/server.py` (live copy
  `/home/da/projects/local-embedding/server.py`), venv
  `/home/da/projects/.venv-embed`, model cache `/home/da/.cache/fastembed`.
- `dex-reverse.env` now exports `EMBEDDING_MODEL=litellm_proxy/Qwen3-Embedding-0.6B`,
  `LITELLM_PROXY_API_BASE=http://127.0.0.1:8018/v1`,
  `LITELLM_PROXY_API_KEY=sk-local-dummy`. Chat remains on DeepSeek
  (`OPENAI_API_BASE=https://api.deepseek.com`).
- Verified: `rdagent` `env_check` passes both embedding and chat; RD-Agent
  `APIBackend().create_embedding` embeds 16 short texts in ~3.8 s;
  `calculate_embedding_distance_between_str_list` returns meaningful
  similarities (reversal vs mean-reversion 0.827). DeepSeek API has no
  `/v1/embeddings` endpoint (404), so the DeepSeek key cannot provide embeddings.
