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
export EMBEDDING_MODEL="litellm_proxy/gemini-embedding-001"
export CONDA_DEFAULT_ENV="rdagent4qlib"        # required or CondaConf fails
export PATH=/opt/rdagent/bin:$PATH
```

Traps learned the hard way:

1. The runtime reads `OPENAI_API_KEY`, not `DEEPSEEK_API_KEY`. The
   `health_check` tool reads `DEEPSEEK_API_KEY`, so it can pass while a real
   `fin_quant` run fails with `Missing credentials ... set the OPENAI_API_KEY`.
   The earlier crypto run's log confirms `openai_api_key='sk-…'`.
2. `CONDA_DEFAULT_ENV` must name the conda env, here `rdagent4qlib`. Without
   it, `fin_quant` crashes with `CondaConf.conda_env_name=None`.
3. `embedding_model=litellm_proxy/gemini-embedding-001` needs a LiteLLM proxy
   key and base URL. It fails with `Missing credentials` without one, but that
   does not block factor generation, only factor retrieval.

## Smoke test

```bash
rdagent health_check     # chat test should pass, embedding test will fail without the proxy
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
