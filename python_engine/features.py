"""
Phase 1B: Behavioral Feature Extractor & Dual Scorer (BotProbability + StrategyQualityScore)
Aggregates fills by order ID (oid) so book-sweeping whale orders are not miscounted
as HFT bursts, then computes timing, circadian, sizing, and execution telemetry features.
"""
from __future__ import annotations

import math
import statistics
import time
from collections import Counter
from typing import Iterable

from models import FreqTier, TradeFill, WalletFeatures, WalletLabel

MAINSTREAM_ASSETS = {
    "BTC", "ETH", "SOL", "BNB", "AVAX", "LINK", "ARB", "OP", "SUI",
    "LTC", "XRP", "DOGE", "ADA", "AAVE", "UNI", "MKR", "HYPE",
    "WBTC", "WETH", "WSOL", "USDC", "USDT", "ZEC",
}

RWA_BASE_ASSETS = {
    "PAXG", "XAUT", "ONDO", "USDY", "OUSG", "BUIDL", "SYRUP",
    "AAPL", "NVDA", "TSLA", "MSFT", "AMZN", "META", "GOOGL", "AMD",
    "SPY", "QQQ", "GLD", "SLV", "GOLD", "SILVER", "OIL", "USOIL", "XYZ100",
}


def classify_frequency_tier(
    orders_per_day: float,
    inter_trade_median_sec: float,
    hold_time_median_hours: float,
    unique_orders: int,
) -> FreqTier:
    """
    Classify execution frequency tier based on daily order throughput & holding horizon:
      - UHFT: >= 100,000 orders/day (or sub-0.8s median interval with >= 100 orders)
      - HFT:  2,000 ~ 100,000 orders/day (seconds ~ minutes hold)
      - MFT:  20 ~ 2,000 orders/day (minutes ~ 1 day intraday hold) [Priority Target]
      - LFT:  < 20 orders/day (days ~ months hold)
    """
    if orders_per_day >= 100_000 or (unique_orders >= 100 and 0 < inter_trade_median_sec < 0.8):
        return "UHFT"
    if orders_per_day >= 2_000:
        return "HFT"
    if orders_per_day >= 20 or (orders_per_day >= 12 and 0 < hold_time_median_hours <= 24.0):
        return "MFT"
    return "LFT"


def classify_asset_category(coin: str) -> tuple[str, bool]:
    upper = coin.upper()
    if ":" in upper:
        return "hip3_rwa", True
    if upper in RWA_BASE_ASSETS:
        return "hip3_rwa", True
    if upper in MAINSTREAM_ASSETS:
        return "mainstream", False
    return "alt", False


def _cv(values: list[float]) -> float:
    clean = [v for v in values if v >= 0]
    if len(clean) < 2:
        return 1.0
    mean = statistics.mean(clean)
    if mean <= 1e-12:
        return 1.0
    return statistics.stdev(clean) / mean


def _shannon_entropy_24h(timestamps_ms: Iterable[int]) -> tuple[float, int]:
    hours = Counter()
    total = 0
    for ts in timestamps_ms:
        hour = int((ts // 1000) // 3600) % 24
        hours[hour] += 1
        total += 1
    if total == 0:
        return 0.0, 0
    entropy = 0.0
    for count in hours.values():
        p = count / total
        if p > 0:
            entropy -= p * math.log2(p)
    max_entropy = math.log2(24)
    return round(entropy / max_entropy, 4), len(hours)


def _group_orders(sorted_fills: list[TradeFill]) -> list[dict]:
    """Aggregate individual book-match fills by order ID (oid)."""
    orders: dict[str, dict] = {}
    for f in sorted_fills:
        key = f.oid or f"{f.timestamp_ms}:{f.asset}:{f.side}"
        if key not in orders:
            orders[key] = {
                "oid": key,
                "timestamp_ms": f.timestamp_ms,
                "asset": f.asset,
                "side": f.side,
                "notional_usd": f.notional_usd,
                "is_maker": f.is_maker,
                "has_cloid": f.has_cloid,
                "is_twap": f.is_twap,
            }
        else:
            orders[key]["notional_usd"] += f.notional_usd
            orders[key]["timestamp_ms"] = min(orders[key]["timestamp_ms"], f.timestamp_ms)
    return sorted(orders.values(), key=lambda x: x["timestamp_ms"])


def _estimate_hold_times_hours(sorted_fills: list[TradeFill]) -> list[float]:
    open_ts_by_asset: dict[str, int] = {}
    hold_hours: list[float] = []
    for fill in sorted_fills:
        side = fill.side.lower()
        if "open" in side or side == "buy":
            open_ts_by_asset.setdefault(fill.asset, fill.timestamp_ms)
        elif ("close" in side or side == "sell") and fill.asset in open_ts_by_asset:
            dt_hours = max(0.0, (fill.timestamp_ms - open_ts_by_asset[fill.asset]) / 3_600_000.0)
            hold_hours.append(dt_hours)
            if "close" in side:
                open_ts_by_asset.pop(fill.asset, None)
    return hold_hours


def extract_features(address: str, fills: list[TradeFill]) -> WalletFeatures:
    now_ms = int(time.time() * 1000)
    if not fills:
        return WalletFeatures(
            address=address,
            calc_time_ms=now_ms,
            sample_trades=0,
            unique_orders=0,
            span_hours=0.0,
            orders_per_hour=0.0,
            orders_per_day=0.0,
            freq_tier="LFT",
            inter_trade_cv=1.0,
            inter_trade_median_sec=0.0,
            sub_5s_burst_ratio=0.0,
            active_hours_entropy=0.0,
            active_hours_count=0,
            weekend_ratio=0.0,
            size_cv=1.0,
            hold_time_median_hours=0.0,
            win_rate=0.0,
            pnl_stability=0.0,
            direction_consistency=0.0,
            maker_ratio=0.0,
            cloid_ratio=0.0,
            twap_ratio=0.0,
            mainstream_share=0.0,
            hip3_rwa_share=0.0,
            bot_score=0.0,
            quality_score=0.0,
            label="unknown",
            signals=["Insufficient fills"],
        )

    ordered = sorted(fills, key=lambda x: x.timestamp_ms)
    n = len(ordered)
    orders = _group_orders(ordered)
    u_orders = len(orders)

    span_hours = round(max(0.01, (ordered[-1].timestamp_ms - ordered[0].timestamp_ms) / 3_600_000.0), 2)
    orders_per_hour = round(u_orders / span_hours, 2)
    orders_per_day = round(orders_per_hour * 24.0, 1)

    # 1. Order-level timing intervals
    order_ts = [o["timestamp_ms"] for o in orders]
    intervals_sec = [
        (order_ts[i] - order_ts[i - 1]) / 1000.0
        for i in range(1, len(order_ts))
    ]
    inter_cv = round(_cv(intervals_sec), 4) if intervals_sec else 1.0
    inter_median = round(statistics.median(intervals_sec), 2) if intervals_sec else 0.0
    sub_5s = (
        sum(1 for dt in intervals_sec if dt <= 5.0) / len(intervals_sec)
        if intervals_sec
        else 0.0
    )

    # 2. Circadian rhythm & weekend ratio
    entropy_norm, active_hours = _shannon_entropy_24h(o["timestamp_ms"] for o in orders)
    weekend_vol = sum(
        f.notional_usd
        for f in ordered
        if ((int(f.timestamp_ms // 86_400_000) + 3) % 7) in (5, 6)
    )
    total_vol = sum(f.notional_usd for f in ordered)
    weekday_vol = total_vol - weekend_vol
    if weekday_vol > 0 and weekend_vol > 0:
        weekend_ratio = round(min(1.5, (weekend_vol / 2.0) / (weekday_vol / 5.0)), 4)
    elif weekend_vol > 0 and span_hours >= 48:
        weekend_ratio = 1.0
    else:
        weekend_ratio = 0.0

    # 3. Order size regularity
    order_notionals = [o["notional_usd"] for o in orders if o["notional_usd"] > 0]
    size_cv = round(_cv(order_notionals), 4)

    # 4. Hold times & realized PnL quality
    holds = _estimate_hold_times_hours(ordered)
    hold_median = round(statistics.median(holds), 3) if holds else 0.0
    freq_tier = classify_frequency_tier(orders_per_day, inter_median, hold_median, u_orders)

    closing_pnls = [f.closed_pnl_usd for f in ordered if abs(f.closed_pnl_usd) > 1e-9]
    win_rate = (
        round(sum(1 for p in closing_pnls if p > 0) / len(closing_pnls), 4)
        if closing_pnls
        else 0.0
    )
    if len(closing_pnls) >= 4:
        mean_pnl = statistics.mean(closing_pnls)
        std_pnl = statistics.stdev(closing_pnls)
        pnl_stability = round(max(0.0, min(1.0, 0.5 + (mean_pnl / (std_pnl + 1e-6)) * 0.5)), 4)
    else:
        pnl_stability = 0.5

    # 5. Direction consistency & execution telemetry
    same_dir = sum(
        1 for i in range(1, u_orders) if orders[i]["side"] == orders[i - 1]["side"]
    )
    dir_consistency = round(same_dir / (u_orders - 1), 4) if u_orders > 1 else 0.0
    maker_ratio = round(sum(1 for f in ordered if f.is_maker) / n, 4)
    cloid_ratio = round(sum(1 for f in ordered if f.has_cloid) / n, 4)
    twap_ratio = round(sum(1 for f in ordered if f.is_twap) / n, 4)

    mainstream_vol = sum(f.notional_usd for f in ordered if f.category == "mainstream")
    hip3_vol = sum(f.notional_usd for f in ordered if f.category == "hip3_rwa")
    mainstream_share = round(mainstream_vol / total_vol, 4) if total_vol > 0 else 0.0
    hip3_rwa_share = round(hip3_vol / total_vol, 4) if total_vol > 0 else 0.0

    # 6. BotProbability scoring (0..1)
    bot_score = 0.0
    signals: list[str] = []

    if cloid_ratio >= 0.60:
        bot_score += 0.24
        signals.append(f"Programmatic client order IDs ({cloid_ratio:.0%})")
    if orders_per_hour >= 40 and u_orders >= 50:
        bot_score += 0.28
        signals.append(f"Non-human order throughput ({orders_per_hour:.1f} orders/hr)")
    elif orders_per_hour >= 15 and u_orders >= 40:
        bot_score += 0.14
        signals.append(f"High-cadence execution ({orders_per_hour:.1f} orders/hr)")
    if sub_5s >= 0.25 and u_orders >= 30:
        bot_score += 0.18
        signals.append(f"Rapid multi-order bursts <=5s ({sub_5s:.0%})")
    elif inter_median > 0 and inter_median <= 15.0 and u_orders >= 30:
        bot_score += 0.12
        signals.append(f"Fast median order interval ({inter_median:.1f}s)")
    if inter_cv < 0.45 and len(intervals_sec) >= 10:
        bot_score += 0.14
        signals.append(f"Metronomic interval CV ({inter_cv:.2f})")
    if size_cv < 0.35 and len(order_notionals) >= 10:
        bot_score += 0.12
        signals.append(f"Uniform order sizing (size CV {size_cv:.2f})")
    if entropy_norm >= 0.85 and active_hours >= 18:
        bot_score += 0.16
        signals.append(f"24/7 circadian coverage ({active_hours}/24 UTC hours)")
    elif entropy_norm >= 0.72 and active_hours >= 14:
        bot_score += 0.08
        signals.append(f"Multi-session schedule ({active_hours}/24 UTC hours)")
    if maker_ratio >= 0.80:
        bot_score += 0.10
        signals.append(f"Resting quote / maker dominance ({maker_ratio:.0%})")
    if twap_ratio >= 0.10:
        bot_score += 0.12
        signals.append(f"Native TWAP execution ({twap_ratio:.0%})")
    if weekend_ratio >= 0.75:
        bot_score += 0.08
        signals.append(f"Consistent weekend volume ({weekend_ratio:.2f}x weekday)")

    bot_score = round(min(1.0, bot_score), 3)

    if bot_score >= 0.62:
        label: WalletLabel = "bot"
    elif bot_score >= 0.36:
        label = "mixed"
    else:
        label = "human"
        if not signals:
            signals.append(
                f"Discretionary cadence ({orders_per_hour:.1f} orders/hr, {active_hours}/24 UTC hours, size CV {size_cv:.2f})"
            )

    # 7. StrategyQualityScore (0..100)
    sample_pts = min(25.0, (u_orders / 100.0) * 25.0)
    win_pts = min(25.0, win_rate * 35.0)
    stability_pts = pnl_stability * 25.0
    focus_pts = min(15.0, (mainstream_share + hip3_rwa_share) * 15.0)
    horizon_pts = 10.0 if (hold_median >= 0.05 or orders_per_hour <= 40.0) else 4.0
    quality_score = round(min(100.0, sample_pts + win_pts + stability_pts + focus_pts + horizon_pts), 1)

    return WalletFeatures(
        address=address,
        calc_time_ms=now_ms,
        sample_trades=n,
        unique_orders=u_orders,
        span_hours=span_hours,
        orders_per_hour=orders_per_hour,
        orders_per_day=orders_per_day,
        freq_tier=freq_tier,
        inter_trade_cv=inter_cv,
        inter_trade_median_sec=inter_median,
        sub_5s_burst_ratio=round(sub_5s, 4),
        active_hours_entropy=entropy_norm,
        active_hours_count=active_hours,
        weekend_ratio=weekend_ratio,
        size_cv=size_cv,
        hold_time_median_hours=hold_median,
        win_rate=win_rate,
        pnl_stability=pnl_stability,
        direction_consistency=dir_consistency,
        maker_ratio=maker_ratio,
        cloid_ratio=cloid_ratio,
        twap_ratio=twap_ratio,
        mainstream_share=mainstream_share,
        hip3_rwa_share=hip3_rwa_share,
        bot_score=bot_score,
        quality_score=quality_score,
        label=label,
        signals=signals,
    )
