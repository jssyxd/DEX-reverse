"""
Phase 1: Core Data Models & Local SQLite Storage
Supports incremental storage of discovered wallets, standardized fills/trades,
and computed behavioral features for mainstream crypto, HIP-3, and RWA assets.
"""
from __future__ import annotations

import json
import sqlite3
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Literal, Optional

WalletLabel = Literal["bot", "human", "mixed", "unknown"]
FreqTier = Literal["UHFT", "HFT", "MFT", "LFT"]


@dataclass
class WalletRecord:
    address: str
    chain: str = "hyperliquid"
    display_name: Optional[str] = None
    source: str = "hyperliquid_leaderboard"
    account_value_usd: float = 0.0
    total_pnl_usd: float = 0.0
    total_volume_usd: float = 0.0
    roi: float = 0.0
    trade_count: int = 0
    unique_orders: int = 0
    first_seen_ms: Optional[int] = None
    last_active_ms: Optional[int] = None
    bot_score: float = 0.0
    quality_score: float = 0.0
    label: WalletLabel = "unknown"
    freq_tier: FreqTier = "LFT"
    asset_focus: str = "mainstream"  # mainstream | hip3_rwa | mixed
    notes: str = ""


@dataclass
class TradeFill:
    tx_hash: str
    tid: str
    oid: str
    address: str
    chain: str
    timestamp_ms: int
    asset: str
    category: str  # mainstream | hip3_rwa | alt
    side: str  # open_long | close_long | open_short | close_short | buy | sell
    price_usd: float
    size_base: float
    notional_usd: float
    closed_pnl_usd: float
    fee_usd: float
    is_maker: bool
    has_cloid: bool
    is_twap: bool
    protocol: str = "hyperliquid"
    is_perp: bool = True
    is_rwa: bool = False


@dataclass
class WalletFeatures:
    address: str
    calc_time_ms: int
    sample_trades: int
    unique_orders: int
    span_hours: float
    orders_per_hour: float
    orders_per_day: float
    freq_tier: FreqTier
    inter_trade_cv: float
    inter_trade_median_sec: float
    sub_5s_burst_ratio: float
    active_hours_entropy: float
    active_hours_count: int
    weekend_ratio: float
    size_cv: float
    hold_time_median_hours: float
    win_rate: float
    pnl_stability: float
    direction_consistency: float
    maker_ratio: float
    cloid_ratio: float
    twap_ratio: float
    mainstream_share: float
    hip3_rwa_share: float
    bot_score: float
    quality_score: float
    label: WalletLabel
    signals: list[str] = field(default_factory=list)


SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS wallets (
    address TEXT PRIMARY KEY,
    chain TEXT NOT NULL,
    display_name TEXT,
    source TEXT NOT NULL,
    account_value_usd REAL DEFAULT 0,
    total_pnl_usd REAL DEFAULT 0,
    total_volume_usd REAL DEFAULT 0,
    roi REAL DEFAULT 0,
    trade_count INTEGER DEFAULT 0,
    unique_orders INTEGER DEFAULT 0,
    first_seen_ms INTEGER,
    last_active_ms INTEGER,
    bot_score REAL DEFAULT 0,
    quality_score REAL DEFAULT 0,
    label TEXT DEFAULT 'unknown',
    freq_tier TEXT DEFAULT 'LFT',
    asset_focus TEXT DEFAULT 'mainstream',
    notes TEXT DEFAULT ''
);

CREATE TABLE IF NOT EXISTS trades (
    id TEXT PRIMARY KEY,
    tx_hash TEXT NOT NULL,
    tid TEXT NOT NULL,
    oid TEXT NOT NULL,
    address TEXT NOT NULL,
    chain TEXT NOT NULL,
    timestamp_ms INTEGER NOT NULL,
    asset TEXT NOT NULL,
    category TEXT NOT NULL,
    side TEXT NOT NULL,
    price_usd REAL NOT NULL,
    size_base REAL NOT NULL,
    notional_usd REAL NOT NULL,
    closed_pnl_usd REAL NOT NULL,
    fee_usd REAL NOT NULL,
    is_maker INTEGER NOT NULL,
    has_cloid INTEGER NOT NULL,
    is_twap INTEGER NOT NULL,
    protocol TEXT NOT NULL,
    is_perp INTEGER NOT NULL,
    is_rwa INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_trades_addr_time ON trades(address, timestamp_ms DESC);

CREATE TABLE IF NOT EXISTS features (
    address TEXT PRIMARY KEY,
    calc_time_ms INTEGER NOT NULL,
    payload_json TEXT NOT NULL
);
"""


class LocalSQLiteStore:
    def __init__(self, db_path: str | Path = "data/wallets.db") -> None:
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self.conn = sqlite3.connect(str(self.db_path))
        self.conn.executescript(SCHEMA_SQL)

    def upsert_wallet(self, wallet: WalletRecord) -> None:
        self.conn.execute(
            """
            INSERT INTO wallets (
                address, chain, display_name, source, account_value_usd,
                total_pnl_usd, total_volume_usd, roi, trade_count, unique_orders,
                first_seen_ms, last_active_ms, bot_score, quality_score,
                label, freq_tier, asset_focus, notes
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(address) DO UPDATE SET
                display_name=excluded.display_name,
                account_value_usd=excluded.account_value_usd,
                total_pnl_usd=excluded.total_pnl_usd,
                total_volume_usd=excluded.total_volume_usd,
                roi=excluded.roi,
                trade_count=excluded.trade_count,
                unique_orders=excluded.unique_orders,
                first_seen_ms=excluded.first_seen_ms,
                last_active_ms=excluded.last_active_ms,
                bot_score=excluded.bot_score,
                quality_score=excluded.quality_score,
                label=excluded.label,
                freq_tier=excluded.freq_tier,
                asset_focus=excluded.asset_focus,
                notes=excluded.notes
            """,
            (
                wallet.address,
                wallet.chain,
                wallet.display_name,
                wallet.source,
                wallet.account_value_usd,
                wallet.total_pnl_usd,
                wallet.total_volume_usd,
                wallet.roi,
                wallet.trade_count,
                wallet.unique_orders,
                wallet.first_seen_ms,
                wallet.last_active_ms,
                wallet.bot_score,
                wallet.quality_score,
                wallet.label,
                wallet.freq_tier,
                wallet.asset_focus,
                wallet.notes,
            ),
        )
        self.conn.commit()

    def upsert_trades(self, trades: list[TradeFill]) -> int:
        rows = [
            (
                f"{t.address}:{t.tid}:{t.tx_hash[:12]}",
                t.tx_hash,
                t.tid,
                t.oid,
                t.address,
                t.chain,
                t.timestamp_ms,
                t.asset,
                t.category,
                t.side,
                t.price_usd,
                t.size_base,
                t.notional_usd,
                t.closed_pnl_usd,
                t.fee_usd,
                int(t.is_maker),
                int(t.has_cloid),
                int(t.is_twap),
                t.protocol,
                int(t.is_perp),
                int(t.is_rwa),
            )
            for t in trades
        ]
        self.conn.executemany(
            """
            INSERT OR IGNORE INTO trades (
                id, tx_hash, tid, oid, address, chain, timestamp_ms, asset,
                category, side, price_usd, size_base, notional_usd,
                closed_pnl_usd, fee_usd, is_maker, has_cloid, is_twap,
                protocol, is_perp, is_rwa
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            rows,
        )
        self.conn.commit()
        return len(rows)

    def save_features(self, feat: WalletFeatures) -> None:
        self.conn.execute(
            """
            INSERT INTO features (address, calc_time_ms, payload_json)
            VALUES (?, ?, ?)
            ON CONFLICT(address) DO UPDATE SET
                calc_time_ms=excluded.calc_time_ms,
                payload_json=excluded.payload_json
            """,
            (feat.address, feat.calc_time_ms, json.dumps(asdict(feat))),
        )
        self.conn.commit()

    def close(self) -> None:
        self.conn.close()
