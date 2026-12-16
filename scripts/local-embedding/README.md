# Local embedding service for RD-Agent

`server.py` serves an OpenAI-compatible `/v1/embeddings` endpoint on CPU using
FastEmbed ONNX int8 `Qwen/Qwen3-Embedding-0.6B-Q` (1024 dimensions). RD-Agent
reaches it through the `litellm_proxy` backend:

```bash
export EMBEDDING_MODEL="litellm_proxy/Qwen3-Embedding-0.6B"
export LITELLM_PROXY_API_BASE="http://127.0.0.1:8018/v1"
export LITELLM_PROXY_API_KEY="sk-local-dummy"
```

Chat remains on DeepSeek (`OPENAI_API_BASE=https://api.deepseek.com`); do not
repoint `OPENAI_API_BASE` at the embedding service.

## Install

```bash
uv venv ~/projects/.venv-embed
uv pip install --python ~/projects/.venv-embed/bin/python fastembed numpy
cp scripts/local-embedding/local-embedding.service.example \
  ~/.config/systemd/user/local-embedding.service
# adjust %h paths in the unit to your checkout and venv
systemctl --user daemon-reload
systemctl --user enable --now local-embedding.service
```

First start downloads the ONNX model into `FASTEMBED_CACHE_DIR`
(`~/.cache/fastembed`). Later starts work offline with `HF_HUB_OFFLINE=1`.

## Check

```bash
curl http://127.0.0.1:8018/health
curl http://127.0.0.1:8018/v1/embeddings \
  -H 'Content-Type: application/json' \
  -d '{"model":"Qwen3-Embedding-0.6B","input":["reversal strategy"]}'
```

The health response reports `served_model` and `fastembed_model`; the embeddings
response returns 1024-dim float vectors (or `encoding_format: "base64"`).
