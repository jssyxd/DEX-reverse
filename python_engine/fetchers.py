"""
Phase 1C: Public No-Login Data Fetchers (Hyperliquid Public API + Birdeye Free Key Client)
"""
from __future__ import annotations

import json
import os
import time
import urllib.error
import urllib.request
from typing import Any, Optional

from features import classify_asset_category
from models import TradeFill, WalletRecord

HL_LEADERBOARD_URL = "https://stats-data.hyperliquid.xyz/Mainnet/leaderboard"
HL_INFO_URL = "https://api.hyperliquid.xyz/info"
BIRDEYE_BASE_URL = "https://public-api.birdeye.so"


class HyperliquidPublicClient:
    def __init__(self, delay_sec: float = 0.25) -> None:
        self.delay_sec = delay_sec
        self.headers = {
            "User-Agent": "Mozilla/5.0 (compatible; AlphaFlowResearch/1.0)",
            "Content-Type": "application/json",
        }

    def fetch_leaderboard(self, window: str = "month", min_pnl: float = 50_000.0, limit: int = 100) -> list[WalletRecord]:
        req = urllib.request.Request(HL_LEADERBOARD_URL, headers={"User-Agent": self.headers["User-Agent"]})
        with urllib.request.urlopen(req, timeout=20) as resp:
            payload = json.loads(resp.read().decode("utf-8"))

        rows = payload.get("leaderboardRows", [])
        candidates: list[WalletRecord] = []

        for row in rows:
            perf_map = dict(row.get("windowPerformances", []))
            w_perf = perf_map.get(window, {})
            pnl = float(w_perf.get("pnl", 0) or 0)
            vlm = float(w_perf.get("vlm", 0) or 0)
            roi = float(w_perf.get("roi", 0) or 0)
            acct_val = float(row.get("accountValue", 0) or 0)

            if pnl >= min_pnl and vlm > 0:
                candidates.append(
                    WalletRecord(
                        address=row["ethAddress"].lower(),
                        chain="hyperliquid",
                        display_name=row.get("displayName"),
                        source=f"hyperliquid_leaderboard_{window}",
                        account_value_usd=round(acct_val, 2),
                        total_pnl_usd=round(pnl, 2),
                        total_volume_usd=round(vlm, 2),
                        roi=round(roi, 4),
                    )
                )

        candidates.sort(key=lambda w: w.total_pnl_usd, reverse=True)
        return candidates[:limit]

    def _post_info(self, body: dict[str, Any], retries: int = 4) -> Any:
        for attempt in range(retries):
            time.sleep(self.delay_sec)
            req = urllib.request.Request(
                HL_INFO_URL,
                data=json.dumps(body).encode("utf-8"),
                headers=self.headers,
                method="POST",
            )
            try:
                with urllib.request.urlopen(req, timeout=20) as resp:
                    return json.loads(resp.read().decode("utf-8"))
            except urllib.error.HTTPError as exc:
                if exc.code == 429 and attempt < retries - 1:
                    wait = (2 ** attempt) * 1.5
                    time.sleep(wait)
                    continue
                raise

    def fetch_hip3_perp_dexs(self) -> list[str]:
        dexs = self._post_info({"type": "perpDexs"})
        return [d["name"] for d in dexs if isinstance(d, dict) and d.get("name")]

    def fetch_user_fills(self, address: str, max_fills: int = 2000) -> list[TradeFill]:
        raw_fills = self._post_info({"type": "userFills", "user": address, "aggregateByTime": False})
        if not isinstance(raw_fills, list):
            return []

        fills: list[TradeFill] = []
        for item in raw_fills[:max_fills]:
            coin = str(item.get("coin", "UNKNOWN"))
            px = float(item.get("px", 0) or 0)
            sz = float(item.get("sz", 0) or 0)
            category, is_rwa = classify_asset_category(coin)
            direction = str(item.get("dir", "")).lower().replace(" ", "_")
            if not direction:
                direction = "buy" if item.get("side") == "B" else "sell"

            fills.append(
                TradeFill(
                    tx_hash=str(item.get("hash", "")),
                    tid=str(item.get("tid", "")),
                    oid=str(item.get("oid", "")),
                    address=address.lower(),
                    chain="hyperliquid",
                    timestamp_ms=int(item.get("time", 0)),
                    asset=coin,
                    category=category,
                    side=direction,
                    price_usd=px,
                    size_base=sz,
                    notional_usd=round(px * sz, 4),
                    closed_pnl_usd=float(item.get("closedPnl", 0) or 0),
                    fee_usd=float(item.get("fee", 0) or 0),
                    is_maker=not bool(item.get("crossed", True)),
                    has_cloid=bool(item.get("cloid")),
                    is_twap=item.get("twapId") is not None,
                    protocol="hyperliquid_hip3" if ":" in coin else "hyperliquid_perp",
                    is_perp=True,
                    is_rwa=is_rwa,
                )
            )
        return fills


class BirdeyeFreeClient:
    """
    Adapter for Birdeye Free API (Solana mainstream & RWA tokens: WSOL, WBTC, WETH, ONDO, USDY).
    Free tier has rate limits (~1 req/sec); enforces polite throttling.
    """

    def __init__(self, api_key: Optional[str] = None, delay_sec: float = 1.1) -> None:
        self.api_key = api_key or os.environ.get("BIRDEYE_API_KEY", "")
        self.delay_sec = delay_sec

    def _get(self, path: str) -> Any:
        if not self.api_key:
            raise RuntimeError("BIRDEYE_API_KEY not configured")
        time.sleep(self.delay_sec)
        req = urllib.request.Request(
            f"{BIRDEYE_BASE_URL}{path}",
            headers={
                "X-API-KEY": self.api_key,
                "x-chain": "solana",
                "accept": "application/json",
            },
        )
        with urllib.request.urlopen(req, timeout=20) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def fetch_token_top_traders(self, token_address: str, time_frame: str = "24h", limit: int = 10) -> list[dict[str, Any]]:
        data = self._get(f"/defi/v2/tokens/top_traders?address={token_address}&time_frame={time_frame}&sort_by=volume&sort_type=desc&offset=0&limit={limit}")
        return data.get("data", {}).get("items", [])

    def fetch_wallet_tx_history(self, wallet: str, limit: int = 50) -> list[dict[str, Any]]:
        data = self._get(f"/v1/wallet/tx_list?wallet={wallet}&limit={limit}")
        return data.get("data", {}).get("solana", [])
