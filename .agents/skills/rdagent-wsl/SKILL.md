---
name: rdagent-wsl
description: Configure and smoke-test RD-Agent with Qlib and DeepSeek inside WSL. Use when running rdagent fin_quant, debugging its LLM credentials, or reproducing the working loop on this machine.
---

# RD-Agent on WSL

Microsoft's RD-Agent runs the Research to Hypothesis to Code to Backtest to
Feedback loop for quant factors. Installed in WSL Ubuntu-24.04 at
`/opt/rdagent` with `rdagent 1.0.0`, `pyqlib 0.9.7`, and Qlib data already
downloaded at `~/.qlib/qlib_data/cn_data`.

## Required environment

Run every RD-Agent command with these. Three of them are traps.

```bash
export BACKEND=rdagent.oai.backend.LiteLLMAPIBackend
export OPENAI_API_KEY="<deepseek key>"        # NOT DEEPSEEK_API_KEY
export OPENAI_API_BASE="https://api.deepseek.com"
export CHAT_MODEL="openai/deepseek-chat"
export EMBEDDING_MODEL="litellm_proxy/Qwen3-Embedding-0.6B"   # local CPU service
export LITELLM_PROXY_API_BASE="http://127.0.0.1:8018/v1"
export LITELLM_PROXY_API_KEY="sk-local-dummy"
export CONDA_DEFAULT_ENV="rdagent4qlib"        # required or CondaConf fails
export PATH=/opt/rdagent/bin:$PATH
export MAX_RETRY=25                           # slower DeepSeek retry budget
export RETRY_WAIT_SECONDS=8                   # avoid 10-retry burst failures
```

Traps learned the hard way:

1. The runtime reads `OPENAI_API_KEY`, not `DEEPSEEK_API_KEY`. The
   `health_check` tool reads `DEEPSEEK_API_KEY`, so it can pass while a real
   `fin_quant` run fails with `Missing credentials ... set the OPENAI_API_KEY`.
   The earlier crypto run's log confirms `openai_api_key='sk-…'`.
2. `CONDA_DEFAULT_ENV` must name the conda env, here `rdagent4qlib`. Without
   it, `fin_quant` crashes with `CondaConf.conda_env_name=None`.
3. `litellm_proxy/*` reads `LITELLM_PROXY_API_BASE` and `LITELLM_PROXY_API_KEY`
   from the environment; do not repoint `OPENAI_API_BASE` at it or the DeepSeek
   chat model breaks. Local service: user systemd unit
   `local-embedding.service` listens on `127.0.0.1:8018/v1` serving FastEmbed
   int8 `Qwen/Qwen3-Embedding-0.6B-Q` (code in this repo at
   `scripts/local-embedding/server.py`, setup in `scripts/local-embedding/README.md`,
   live copy `/home/da/projects/local-embedding/server.py`, venv
   `/home/da/projects/.venv-embed`, model cache `/home/da/.cache/fastembed`).
   Check with `systemctl --user status local-embedding.service` and
   `curl --noproxy '*' http://127.0.0.1:8018/health`; restart with
   `systemctl --user restart local-embedding.service`. Loopback requests must bypass
   any HTTP proxy.

## Smoke test

```bash
rdagent health_check     # chat and embedding tests should both pass
rdagent fin_quant        # observe Start Loop 0, Step 0: direct_exp_gen
```

A working run shows Loop 0 completing: the chat model proposes factors, the
coder writes them, execution runs under `conda run -n rdagent4qlib`, and the
feedback loop corrects real errors. Two observed corrections were
`KeyError: 'close'` fixed to the `$close` column, then a three-level
MultiIndex from a groupby-rolling reduced back to two levels.

A later loop can fail with `Failed to create chat completion after 10 retries`,
which is DeepSeek rate limiting on the burst of chat calls, not a config
error. Raise the rate limit or slow the loop for a full run.

`MAX_RETRY=25 RETRY_WAIT_SECONDS=8` (loaded from `dex-reverse.env`) widens the
retry window. If throttling persists, set `CHAT_MODEL=openai/deepseek-flash`
(probed live) while keeping `OPENAI_API_BASE=https://api.deepseek.com`; the
embedding model stays local on `127.0.0.1:8018`.
