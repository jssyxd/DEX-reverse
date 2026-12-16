#!/usr/bin/env python3
"""Local OpenAI-compatible /v1/embeddings server backed by FastEmbed ONNX on CPU."""

from __future__ import annotations

import argparse
import base64
import json
import logging
import os
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import numpy as np
from fastembed import TextEmbedding

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
LOG = logging.getLogger("local-embedding")


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser()
    p.add_argument("--host", default=os.environ.get("EMBEDDING_HOST", "127.0.0.1"))
    p.add_argument("--port", type=int, default=int(os.environ.get("EMBEDDING_PORT", "8018")))
    p.add_argument(
        "--fastembed-model",
        default=os.environ.get("FASTEMBED_MODEL", "Qwen/Qwen3-Embedding-0.6B-Q"),
    )
    p.add_argument(
        "--served-model",
        default=os.environ.get("SERVED_MODEL_NAME", "Qwen3-Embedding-0.6B"),
    )
    p.add_argument(
        "--cache-dir",
        default=os.environ.get("FASTEMBED_CACHE_DIR", "/home/da/.cache/fastembed"),
    )
    p.add_argument("--threads", type=int, default=int(os.environ.get("EMBEDDING_THREADS", "8")))
    p.add_argument("--batch-size", type=int, default=int(os.environ.get("EMBEDDING_BATCH_SIZE", "16")))
    p.add_argument(
        "--max-chars",
        type=int,
        default=int(os.environ.get("EMBEDDING_MAX_CHARS", "0")),
        help="Truncate each input to N characters before embedding; 0 disables.",
    )
    return p.parse_args()


ARGS = parse_args()
# Loading can take a while and FastEmbed may download the ONNX model on first run.
MODEL = TextEmbedding(
    model_name=ARGS.fastembed_model,
    cache_dir=ARGS.cache_dir,
    threads=ARGS.threads,
)
EMBED_LOCK = threading.Lock()


def embed_texts(texts: list[str]) -> list[list[float]]:
    if not texts:
        return []
    prepared = texts
    if ARGS.max_chars > 0:
        prepared = [t[: ARGS.max_chars] for t in texts]
    with EMBED_LOCK:
        vectors = MODEL.embed(prepared, batch_size=ARGS.batch_size)
        return [np.asarray(v, dtype=np.float32).tolist() for v in vectors]


def approx_tokens(texts: list[str]) -> int:
    return sum(max(1, len(t) // 4) for t in texts)


class Handler(BaseHTTPRequestHandler):
    server_version = "local-embedding/1.0"

    def log_message(self, fmt: str, *args: Any) -> None:
        LOG.info("%s - %s", self.address_string(), fmt % args)

    def _send_json(self, status: int, payload: dict[str, Any]) -> None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _error(self, status: int, message: str, err_type: str = "invalid_request_error") -> None:
        self._send_json(status, {"error": {"message": message, "type": err_type, "param": None, "code": None}})

    def do_GET(self) -> None:  # noqa: N802
        path = self.path.split("?", 1)[0].rstrip("/")
        if path in ("", "/health", "/healthz"):
            self._send_json(
                200,
                {
                    "status": "ok",
                    "served_model": ARGS.served_model,
                    "fastembed_model": ARGS.fastembed_model,
                },
            )
        elif path in ("/v1/models", "/models"):
            self._send_json(
                200,
                {
                    "object": "list",
                    "data": [
                        {
                            "id": ARGS.served_model,
                            "object": "model",
                            "owned_by": "local",
                        }
                    ],
                },
            )
        else:
            self._error(404, f"Not found: {self.path}")

    def do_POST(self) -> None:  # noqa: N802
        path = self.path.split("?", 1)[0].rstrip("/")
        if path not in ("/v1/embeddings", "/embeddings"):
            self._error(404, f"Not found: {self.path}")
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(length) or b"{}")
        except (ValueError, json.JSONDecodeError) as exc:
            self._error(400, f"Invalid JSON body: {exc}")
            return

        raw_input = body.get("input")
        if isinstance(raw_input, str):
            texts = [raw_input]
        elif isinstance(raw_input, list) and all(isinstance(x, str) for x in raw_input):
            texts = raw_input
        else:
            self._error(400, "'input' must be a string or a list of strings")
            return

        model = body.get("model") or ARGS.served_model
        encoding_format = body.get("encoding_format", "float")
        if encoding_format not in ("float", "base64"):
            self._error(400, f"Unsupported encoding_format: {encoding_format}")
            return

        started = time.monotonic()
        try:
            vectors = embed_texts(texts)
        except Exception as exc:  # noqa: BLE001
            LOG.exception("embedding failed")
            self._error(500, f"Embedding failed: {exc}", err_type="server_error")
            return
        elapsed_ms = (time.monotonic() - started) * 1000.0

        data = []
        for idx, vec in enumerate(vectors):
            if encoding_format == "base64":
                encoded: Any = base64.b64encode(np.asarray(vec, dtype="<f4").tobytes()).decode("ascii")
            else:
                encoded = vec
            data.append({"object": "embedding", "embedding": encoded, "index": idx})

        tokens = approx_tokens(texts)
        LOG.info(
            "embedded model=%s n=%d chars=%d dim=%d in %.1f ms",
            model,
            len(texts),
            sum(len(t) for t in texts),
            len(vectors[0]) if vectors else 0,
            elapsed_ms,
        )
        self._send_json(
            200,
            {
                "object": "list",
                "data": data,
                "model": model,
                "usage": {"prompt_tokens": tokens, "total_tokens": tokens},
            },
        )


def main() -> None:
    # Warm up so the first RD-Agent request does not pay graph initialization.
    t0 = time.monotonic()
    warm = embed_texts(["warmup"])
    LOG.info(
        "model ready in %.1fs: served=%s fastembed=%s dim=%d listen=http://%s:%d/v1",
        time.monotonic() - t0,
        ARGS.served_model,
        ARGS.fastembed_model,
        len(warm[0]),
        ARGS.host,
        ARGS.port,
    )
    server = ThreadingHTTPServer((ARGS.host, ARGS.port), Handler)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
