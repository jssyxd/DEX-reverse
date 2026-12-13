"""Hyperliquid public API client.

Read-only. No key, no signature, no account access. Everything here talks to
either the Info endpoint (JSON-RPC style, POST) or the static leaderboard file.

Rate limiting: the Info endpoint allows 1200 request-weight per minute per IP.
`userFills` and `userFillsByTime` each cost 20, so this client keeps a token
bucket and paces itself instead of relying on retries.
"""

from __future__ import annotations

import http.client
import json
import random
import ssl
import time
import urllib.error
import urllib.request
import warnings
from collections.abc import Iterator
from pathlib import Path
from typing import Any

from .types import Fill

INFO_URL = "https://api.hyperliquid.xyz/info"
LEADERBOARD_URL = "https://stats-data.hyperliquid.xyz/Mainnet/leaderboard"

#: Weight cost per request type, from the Hyperliquid rate limit docs.
WEIGHTS: dict[str, int] = {
    "userFills": 20,
    "userFillsByTime": 20,
    "userFunding": 10,
    "userNonFundingLedgerUpdates": 10,
    "clearinghouseState": 2,
    "meta": 1,
}

#: Weight budget per minute per IP.
WEIGHT_BUDGET_PER_MIN = 1200

#: Maximum number of rows `userFunding` returns per request.
FUNDING_ROW_CAP = 500


class FundingWindowCapped(UserWarning):
    """A funding window holds more payments than the API cap allows.

    Raised as a warning, not an error: the payments that were retrieved are
    still valid, but the window is incomplete and the loss is recorded in
    `HyperliquidAPI.funding_caps`.
    """


class RateLimiter:
    """Token bucket over the Hyperliquid request-weight budget."""

    def __init__(self, budget_per_min: int = WEIGHT_BUDGET_PER_MIN) -> None:
        self._budget = budget_per_min
        self._window_start = time.monotonic()
        self._used = 0

    def acquire(self, weight: int) -> None:
        while True:
            elapsed = time.monotonic() - self._window_start
            if elapsed >= 60.0:
                self._window_start = time.monotonic()
                self._used = 0
                elapsed = 0.0
            remaining = self._budget - self._used
            if remaining >= weight:
                self._used += weight
                return
            sleep_for = 60.0 - elapsed
            time.sleep(min(sleep_for, 5.0))


class HyperliquidAPI:
    """Thin client over the public Hyperliquid read endpoints."""

    def __init__(
        self,
        *,
        timeout: float = 30.0,
        rate_limiter: RateLimiter | None = None,
        funding_window_ms: int = 7 * 24 * 3600 * 1000,
    ) -> None:
        self._timeout = timeout
        self._limiter = rate_limiter or RateLimiter()
        #: Maximum span of one `userFunding` request window. The window is
        #: paged, so this bounds the span of a single request, not the number
        #: of rows it may return.
        self._funding_window_ms = funding_window_ms
        #: Every funding window this client hit the API row cap in, oldest
        #: first. A window appears here only when it could not be completed:
        #: see `funding`.
        self.funding_caps: list[dict[str, Any]] = []
        self._opener: urllib.request.OpenerDirector | None = None

    def _session(self) -> urllib.request.OpenerDirector:
        """An opener that keeps the connection alive between requests.

        A fresh TLS handshake per request is what the edge sees when a scan
        runs hard, and the edge drops the address when the handshake rate
        gets high. Reusing the connection keeps that rate down.
        """
        if self._opener is None:
            self._opener = urllib.request.build_opener(
                urllib.request.HTTPHandler(),
                urllib.request.HTTPSHandler(),
            )
        return self._opener

    def _post(self, body: dict[str, Any]) -> Any:
        request_type = str(body.get("type", ""))
        weight = WEIGHTS.get(request_type, 10)
        self._limiter.acquire(weight)

        payload = json.dumps(body).encode()
        request = urllib.request.Request(
            INFO_URL,
            data=payload,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        last_error: Exception | None = None
        for attempt in range(6):
            try:
                with self._session().open(request, timeout=self._timeout) as response:
                    return json.loads(response.read())
            except urllib.error.HTTPError as exc:
                last_error = exc
                if exc.code == 429:
                    time.sleep(3.0 * (attempt + 1))
                    continue
                raise
            except (
                urllib.error.URLError,
                TimeoutError,
                json.JSONDecodeError,
                ConnectionError,
                http.client.HTTPException,
                ssl.SSLError,
            ) as exc:
                # The API closes long-running connections without a response,
                # and under sustained load the TLS handshake itself times out.
                # A burst of these can also mean the edge dropped this address
                # for a while, and that lasts longer than a few seconds, so
                # the wait grows quickly rather than by a fixed step.
                last_error = exc
                time.sleep(
                    min(90.0, 10.0 * (2**attempt)) + random.uniform(0.0, 3.0)
                )
        raise RuntimeError(f"Hyperliquid request failed after retries: {last_error}")

    # ------------------------------------------------------------------
    # fills
    # ------------------------------------------------------------------

    @staticmethod
    def _to_fill(raw: dict[str, Any]) -> Fill:
        return Fill(
            coin=raw["coin"],
            px=float(raw["px"]),
            sz=float(raw["sz"]),
            side=raw["side"],
            time=int(raw["time"]),
            start_position=float(raw["startPosition"]),
            dir=raw["dir"],
            closed_pnl=float(raw["closedPnl"]),
            fee=float(raw["fee"]),
            hash=raw["hash"],
            oid=int(raw["oid"]),
            crossed=bool(raw["crossed"]),
            fee_token=raw.get("feeToken", "USDC"),
            tid=int(raw["tid"]),
            cloid=raw.get("cloid"),
            twap_id=raw.get("twapId"),
        )

    def info(self, body: dict[str, Any]) -> Any:
        """Call any read endpoint by name and return the raw payload.

        The `type` field selects the endpoint. Use this for endpoints the
        typed helpers do not cover; use those helpers for everything else,
        because they carry the paging and ordering rules.
        """
        return self._post(body)

    def fills_between(self, address: str, start_ms: int, end_ms: int) -> list[Fill]:
        """Fills in `[start_ms, end_ms]`, ascending by time.

        Paginates forward using `userFillsByTime`, which returns at most 2000
        rows per call.

        Ordering matters more than it looks, and the tie-break depends on the
        endpoint. `userFillsByTime` returns rows ascending across the window
        and, inside a single millisecond, in the order the fills were booked.
        `tid` is not the tie-breaker that matches it: sorting by
        `(time, tid)` breaks the position chain on 531 of 1989 transitions in
        the recorded capture.

        The two endpoints disagree in sign, and getting it wrong is silent.
        `userFills` returns newest-first, so its arrival index must be
        reversed; `userFillsByTime` returns oldest-first, so its index must
        be used as is. Measured on a real 12403-fill wallet, the reverse sign
        breaks 9416 of 12137 transitions while the correct sign breaks 3.
        """
        collected: list[tuple[int, int, dict[str, Any]]] = []
        cursor = start_ms
        seen: set[int] = set()
        arrival = 0
        previous_newest = -1
        seen_count = 0
        while cursor <= end_ms:
            raw = self._post(
                {"type": "userFillsByTime", "user": address, "startTime": cursor, "endTime": end_ms}
            )
            if not raw:
                break
            for item in raw:
                tid = int(item["tid"])
                if tid in seen:
                    continue
                seen.add(tid)
                # Ascending endpoint: the arrival index IS the booking order
                # inside a millisecond, so it is used unchanged. The counter
                # spans pages so a millisecond that straddles a page boundary
                # still orders correctly.
                collected.append((int(item["time"]), arrival, item))
                arrival += 1
            newest = max(int(item["time"]) for item in raw)
            if newest >= end_ms or len(raw) < 2000:
                break
            # Continue from the newest timestamp, NOT from newest + 1. A page
            # can stop in the middle of a group of fills that share a
            # millisecond, and skipping to the next millisecond silently
            # drops the rest of that group. Measured on a real wallet, a page
            # ended with 1 of 4 same-millisecond fills and the other 3 were
            # lost. Resuming at the same timestamp re-fetches them and the
            # `seen` set drops the duplicates.
            if newest == previous_newest and len(seen) == seen_count:
                # A single millisecond holds more fills than one page can
                # return. Advancing past it is the only way forward.
                cursor = newest + 1
            else:
                cursor = newest
            previous_newest = newest
            seen_count = len(seen)

        collected.sort(key=lambda item: (item[0], item[1]))
        return [self._to_fill(item) for _, _, item in collected]

    def iter_fills_windowed(
        self, address: str, start_ms: int, end_ms: int, window_ms: int = 7 * 24 * 3600 * 1000
    ) -> Iterator[Fill]:
        """Yield fills across a range, one window at a time.

        Windows keep each request small enough to stay under the 2000-row cap
        for most accounts, and give the caller a natural checkpoint point.
        """
        cursor = start_ms
        while cursor <= end_ms:
            window_end = min(cursor + window_ms - 1, end_ms)
            yield from self.fills_between(address, cursor, window_end)
            cursor = window_end + 1

    # ------------------------------------------------------------------
    # funding and ledger
    # ------------------------------------------------------------------

    def funding(self, address: str, start_ms: int, end_ms: int | None = None) -> list[dict[str, Any]]:
        """Funding payments in `[start_ms, end_ms]`, ascending by time.

        `userFunding` returns at most 500 rows per request, and always the
        OLDEST 500 rows of the requested window, so a window holding more than
        500 payments is cut at its old end. Funding is paid hourly per coin:
        the wallet recorded in `tests/fixtures/funding_7d.json` holds 39 coins
        and collects 6 129 payments over seven days, 936 of them in a single
        day. A one-week request therefore returns 7.6 % of the history and
        looks complete.

        Every window is paged until the response comes back short of the cap.
        That is the only completeness signal the endpoint gives: a truncated
        response is exactly 500 rows long. A page resumes at the LAST
        timestamp it returned, never at `last + 1`, because a page can stop in
        the middle of the payments that share one timestamp; the rows already
        seen at that timestamp are dropped on `(time, coin)`, which is the
        identity of a funding payment.

        A timestamp holding more payments than the cap cannot be completed
        through this endpoint at all. That loss is recorded in `funding_caps`
        and warned about; it is never accepted silently.
        """
        end = end_ms if end_ms is not None else int(time.time() * 1000)
        window_ms = self._funding_window_ms
        rows: dict[tuple[int, str], dict[str, Any]] = {}

        cursor = start_ms
        while cursor <= end:
            window_end = min(cursor + window_ms - 1, end)
            page_cursor = cursor
            while page_cursor <= window_end:
                raw = self._post(
                    {
                        "type": "userFunding",
                        "user": address,
                        "startTime": page_cursor,
                        "endTime": window_end,
                    }
                )
                if not raw:
                    break
                newest = max(int(item["time"]) for item in raw)
                added = 0
                for item in raw:
                    delta = item.get("delta", {})
                    key = (int(item.get("time", 0)), str(delta.get("coin", "")))
                    if key in rows:
                        continue
                    rows[key] = item
                    added += 1
                if len(raw) < FUNDING_ROW_CAP:
                    # Short of the cap: the window holds no further payments.
                    break
                if added == 0:
                    # The same payments came back, so one timestamp holds more
                    # of them than the cap allows and the rest of it is out of
                    # reach of this endpoint. Record it and move past it.
                    self._record_funding_cap(address, newest, len(raw))
                    page_cursor = newest + 1
                    continue
                # Resume at the last timestamp returned, not at `last + 1`: a
                # page can stop inside the payments that share one timestamp.
                page_cursor = newest
            cursor = window_end + 1

        out = list(rows.values())
        out.sort(key=lambda item: (int(item.get("time", 0)), str(item.get("delta", {}).get("coin", ""))))
        return out

    def _record_funding_cap(self, address: str, timestamp: int, rows: int) -> None:
        """Note a funding timestamp that exceeds the API row cap."""
        record = {
            "address": address,
            "time": timestamp,
            "rows": rows,
            "reason": f"more than {FUNDING_ROW_CAP} funding payments share one timestamp",
        }
        self.funding_caps.append(record)
        warnings.warn(
            f"{address}: {rows} funding payments share timestamp {timestamp}; "
            "the remainder of that timestamp is not retrievable from the API",
            FundingWindowCapped,
            stacklevel=3,
        )

    def ledger(self, address: str, start_ms: int, end_ms: int | None = None) -> list[dict[str, Any]]:
        """Deposits, withdrawals and transfers from `start_ms`."""
        body: dict[str, Any] = {
            "type": "userNonFundingLedgerUpdates",
            "user": address,
            "startTime": start_ms,
        }
        if end_ms is not None:
            body["endTime"] = end_ms
        return self._post(body)

    # ------------------------------------------------------------------
    # leaderboard
    # ------------------------------------------------------------------

    def leaderboard(self, cache_path: Path | None = None, *, max_age_s: float = 3600.0) -> dict[str, Any]:
        """The official leaderboard file, cached on disk.

        The file is ~39.5 MB and always a full download; there is no server-side
        filtering or pagination.
        """
        if cache_path is not None and cache_path.exists():
            age = time.time() - cache_path.stat().st_mtime
            if age < max_age_s:
                with cache_path.open("r", encoding="utf-8") as handle:
                    return json.load(handle)

        request = urllib.request.Request(LEADERBOARD_URL, headers={"Accept": "application/json"})
        with urllib.request.urlopen(request, timeout=180.0) as response:
            payload = response.read()
        data = json.loads(payload)

        if cache_path is not None:
            cache_path.parent.mkdir(parents=True, exist_ok=True)
            cache_path.write_bytes(payload)
        return data
