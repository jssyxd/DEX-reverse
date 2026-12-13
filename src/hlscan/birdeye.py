"""Birdeye public API client, the Solana data source of the scanner.

Read-only, but not anonymous: every request carries an API key, read at call
time from the argument or from `BIRDEYE_API_KEY`.

The free tier allows 60 requests per minute for all of an operator's keys
together, so a 429 can be caused by another process spending the same budget.
The client therefore paces itself with a token bucket, and waits a growing,
jittered time on a 429 instead of a fixed step.

Every response body is written under `data/raw/birdeye/` before it is parsed,
so a parser fix can be replayed from the capture and costs no new request.
See `.field-guide/birdeye-api.md` for what the endpoints really return.
"""

from __future__ import annotations

import hashlib
import json
import os
import random
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

BASE = "https://public-api.birdeye.so"

#: Where every raw response body is written before it is parsed.
RAW_DIR = Path("data/raw/birdeye")

#: Requests per minute the free tier allows, for all of an operator's keys together.
BUDGET_PER_MIN = 60

MAX_ATTEMPTS = 4
RETRY_BASE_S = 15.0
RETRY_MAX_S = 60.0
RETRY_JITTER_S = 5.0

_UNSAFE = re.compile(r"[^A-Za-z0-9._-]")
_MAX_CAPTURE_NAME = 200


class BirdeyeError(RuntimeError):
    """A request failed, or its payload reported `success: false`."""


class RateLimiter:
    """Token bucket over the Birdeye requests-per-minute budget."""

    def __init__(self, budget_per_min: int = BUDGET_PER_MIN) -> None:
        self._budget = budget_per_min
        self._window_start = time.monotonic()
        self._used = 0

    def acquire(self) -> None:
        while True:
            elapsed = time.monotonic() - self._window_start
            if elapsed >= 60.0:
                self._window_start = time.monotonic()
                self._used = 0
                elapsed = 0.0
            if self._used < self._budget:
                self._used += 1
                return
            time.sleep(min(60.0 - elapsed, 5.0))


def _safe(text: str) -> str:
    return _UNSAFE.sub("_", text)


def _capture_name(path: str, params: dict[str, Any]) -> str:
    """A file name that identifies one request and cannot leave the directory."""
    kind = path.rsplit("/", 1)[-1]
    address = _safe(str(params["address"]))
    rest = "_".join(
        f"{_safe(key)}-{_safe(str(params[key]))}" for key in sorted(params) if key != "address"
    )
    name = f"{kind}_{address}_{rest}" if rest else f"{kind}_{address}"
    if len(name) > _MAX_CAPTURE_NAME:
        digest = hashlib.sha256(urllib.parse.urlencode(sorted(params.items())).encode())
        name = f"{kind}_{address}_{digest.hexdigest()[:16]}"
    return f"{name}.json"


def _message(body: bytes) -> str:
    """The `message` of an error payload, or the start of the body itself."""
    try:
        payload = json.loads(body)
    except (json.JSONDecodeError, UnicodeDecodeError):
        return body.decode("utf-8", errors="replace").strip()[:200]
    if isinstance(payload, dict):
        return str(payload.get("message", payload))
    return str(payload)


class BirdeyeAPI:
    """Thin client over the Birdeye endpoints the scanner reads."""

    def __init__(
        self,
        api_key: str | None = None,
        *,
        chain: str = "solana",
        timeout: float = 30.0,
        budget_per_min: int = BUDGET_PER_MIN,
        raw_dir: Path = RAW_DIR,
    ) -> None:
        self._api_key = api_key
        self._chain = chain
        self._timeout = timeout
        self._limiter = RateLimiter(budget_per_min)
        self._raw_dir = raw_dir

    def _get(self, path: str, params: dict[str, Any]) -> list[dict[str, Any]]:
        key = self._api_key if self._api_key is not None else os.environ.get("BIRDEYE_API_KEY")
        if not key:
            raise BirdeyeError("no API key: pass api_key=... or set BIRDEYE_API_KEY")

        request = urllib.request.Request(
            f"{BASE}{path}?{urllib.parse.urlencode(params)}",
            headers={"X-API-KEY": key, "x-chain": self._chain, "accept": "application/json"},
        )
        for attempt in range(MAX_ATTEMPTS):
            self._limiter.acquire()
            try:
                with urllib.request.urlopen(request, timeout=self._timeout) as response:
                    body = response.read()
            except urllib.error.HTTPError as exc:
                if exc.code != 429:
                    raise BirdeyeError(
                        f"{path} returned HTTP {exc.code}: {_message(exc.read())}"
                    ) from exc
                if attempt == MAX_ATTEMPTS - 1:
                    break
                # The budget is shared with every other key the operator holds,
                # so the wait has to grow and must not line up with theirs.
                time.sleep(
                    min(RETRY_MAX_S, RETRY_BASE_S * 2**attempt)
                    + random.uniform(0.0, RETRY_JITTER_S)
                )
                continue

            self._raw_dir.mkdir(parents=True, exist_ok=True)
            (self._raw_dir / _capture_name(path, params)).write_bytes(body)

            try:
                payload = json.loads(body)
            except (json.JSONDecodeError, UnicodeDecodeError) as exc:
                raise BirdeyeError(f"{path} returned a body that is not JSON") from exc
            if not payload.get("success"):
                raise BirdeyeError(f"{path} failed: {payload.get('message', 'no message')}")
            items = (payload.get("data") or {}).get("items")
            if not isinstance(items, list):
                raise BirdeyeError(f"{path} returned no data.items")
            return items
        raise BirdeyeError(f"{path} was rate limited {MAX_ATTEMPTS} times")

    def top_traders(
        self,
        token_address: str,
        *,
        sort_by: str = "realized_pnl",
        time_frame: str = "24h",
        limit: int = 10,
        offset: int = 0,
        **filters: int | float,
    ) -> list[dict[str, Any]]:
        """The wallets that traded one token most, with their numbers over a window.

        `limit` cannot exceed 10: a larger one is rejected with HTTP 400, so the
        default is the cap and deeper pages come from `offset`.

        `sort_by` accepts volume, trade, total_pnl, realized_pnl, unrealized_pnl,
        volume_usd and hold_volume. `time_frame` accepts 30m, 1h, 2h, 4h, 6h, 8h,
        12h, 24h, 2d, 3d, 7d, 14d, 30d, and all_time on Solana.

        The filters Birdeye understands are min_trade, max_trade, min_volume,
        max_volume, min_volume_usd, max_volume_usd, min_realized_pnl,
        max_realized_pnl, min_unrealized_pnl and max_unrealized_pnl. They are
        passed through untouched, so the API decides what it accepts.

        Each item carries owner, trade, tradeBuy, tradeSell, volume, volumeUsd,
        volumeBuyUSD, volumeSellUSD, totalPnl, realizedPnl, unrealizedPnl,
        holdVolume, holdVolumeUsd, avgBuyPrice, avgSellPrice, firstTradeUnixTime,
        lastTradeUnixTime, tags and tokenAddress.
        """
        params: dict[str, Any] = {
            "address": token_address,
            "sort_by": sort_by,
            "time_frame": time_frame,
            "offset": offset,
            "limit": limit,
            **filters,
        }
        return self._get("/defi/v2/tokens/top_traders", params)

    def markets(self, token_address: str, *, sort_by: str = "liquidity", limit: int = 20) -> list[dict[str, Any]]:
        """The pools a token trades in, sorted descending by `sort_by`.

        Each item carries base, quote, name, source, address, price, liquidity,
        volume24h, trade24h and uniqueWallet24h.
        """
        params: dict[str, Any] = {
            "address": token_address,
            "sort_by": sort_by,
            "sort_type": "desc",
            "limit": limit,
        }
        return self._get("/defi/v2/markets", params)

    def trader_txs(
        self,
        address: str,
        *,
        limit: int = 100,
        offset: int = 0,
        after_time: int | None = None,
        before_time: int | None = None,
    ) -> list[dict[str, Any]]:
        """The swaps of one wallet inside a time range, newest first.

        The API caps `offset + limit` at 10000.

        Each item carries a base and a quote object with symbol, address,
        decimals, ui_amount, price and type_swap, plus tx_hash, block_unix_time,
        tx_type, owner, source, volume_usd and volume. `type_swap` is `from` or
        `to` and says which side of the swap the wallet gave or received.
        """
        params: dict[str, Any] = {"address": address, "offset": offset, "limit": limit}
        if after_time is not None:
            params["after_time"] = after_time
        if before_time is not None:
            params["before_time"] = before_time
        return self._get("/trader/txs/seek_by_time", params)
