"""
Sandbox Experiment Runner:
Discovers wallets from Hyperliquid's public leaderboard, fetches up to 2000 fills per wallet,
extracts order-aggregated behavioral features, classifies bot vs human, and persists to SQLite + JSON.
"""
from __future__ import annotations

import json
import time
from dataclasses import asdict
from pathlib import Path

from features import extract_features
from fetchers import HyperliquidPublicClient
from models import LocalSQLiteStore, TradeFill, WalletFeatures, WalletRecord


def run_sandbox_experiment(target_count: int = 5, scan_limit: int = 30) -> dict:
    client = HyperliquidPublicClient(delay_sec=0.4)
    # Recreate clean db for reproducible experiment
    db_path = Path("data/wallets.db")
    if db_path.exists():
        db_path.unlink()
    store = LocalSQLiteStore(db_path)

    print("[1/4] Crawling Hyperliquid public leaderboard (month window, min_pnl=$50k)...")
    candidates = client.fetch_leaderboard(window="month", min_pnl=50_000.0, limit=scan_limit)
    print(f"      Discovered {len(candidates)} candidate wallets.")

    analyzed = []
    seen_labels: dict[str, int] = {"bot": 0, "mixed": 0, "human": 0}

    print("[2/4] Fetching up to 2000 fills/wallet & extracting behavioral features...")
    for cand in candidates:
        fills = client.fetch_user_fills(cand.address, max_fills=2000)
        if len(fills) < 30:
            continue

        feat = extract_features(cand.address, fills)
        timestamps = [f.timestamp_ms for f in fills]
        cand.trade_count = len(fills)
        cand.unique_orders = feat.unique_orders
        cand.first_seen_ms = min(timestamps)
        cand.last_active_ms = max(timestamps)
        cand.bot_score = feat.bot_score
        cand.quality_score = feat.quality_score
        cand.label = feat.label
        cand.freq_tier = feat.freq_tier
        if feat.hip3_rwa_share >= 0.10:
            cand.asset_focus = "hip3_rwa"
        elif feat.mainstream_share >= 0.50:
            cand.asset_focus = "mainstream"
        else:
            cand.asset_focus = "mixed"

        asset_stats: dict[str, dict] = {}
        hourly_counts = [0] * 24
        for f in fills:
            h = int((f.timestamp_ms // 1000) // 3600) % 24
            hourly_counts[h] += 1
            st = asset_stats.setdefault(
                f.asset,
                {"asset": f.asset, "category": f.category, "trades": 0, "notional_usd": 0.0, "closed_pnl_usd": 0.0},
            )
            st["trades"] += 1
            st["notional_usd"] = round(st["notional_usd"] + f.notional_usd, 2)
            st["closed_pnl_usd"] = round(st["closed_pnl_usd"] + f.closed_pnl_usd, 2)

        top_assets = sorted(asset_stats.values(), key=lambda x: x["notional_usd"], reverse=True)[:10]

        analyzed.append({
            "wallet": asdict(cand),
            "features": asdict(feat),
            "hourly_counts": hourly_counts,
            "top_assets": top_assets,
            "trades": [asdict(f) for f in sorted(fills, key=lambda x: x.timestamp_ms, reverse=True)[:200]],
        })

        seen_labels[feat.label] = seen_labels.get(feat.label, 0) + 1
        if len(analyzed) >= 24 and seen_labels["bot"] >= 2 and seen_labels["human"] >= 1:
            break

    selected = []
    used_addrs = set()

    def pick_first(predicate):
        for item in analyzed:
            addr = item["wallet"]["address"]
            if addr not in used_addrs and predicate(item):
                used_addrs.add(addr)
                selected.append(item)
                return True
        return False

    # Select diverse showcase: MFT Bot/Mixed (priority), HIP-3/RWA trader, HFT Maker Bot, HFT Taker Bot, Human/Mixed
    pick_first(lambda x: x["features"]["freq_tier"] == "MFT" and x["wallet"]["label"] in ("bot", "mixed"))
    pick_first(lambda x: x["wallet"]["asset_focus"] == "hip3_rwa")
    pick_first(lambda x: x["wallet"]["label"] == "bot" and x["features"]["maker_ratio"] >= 0.7)
    pick_first(lambda x: x["wallet"]["label"] == "bot" and x["features"]["maker_ratio"] < 0.5)
    pick_first(lambda x: x["wallet"]["label"] == "human")
    pick_first(lambda x: x["wallet"]["label"] == "mixed")

    for item in analyzed:
        if len(selected) >= target_count:
            break
        addr = item["wallet"]["address"]
        if addr not in used_addrs:
            used_addrs.add(addr)
            selected.append(item)

    print(f"[3/4] Persisting {len(selected)} selected wallets to SQLite & JSON...")
    for item in selected:
        w_obj = WalletRecord(**item["wallet"])
        f_obj = WalletFeatures(**item["features"])
        t_objs = [TradeFill(**t) for t in item["trades"]]
        store.upsert_wallet(w_obj)
        store.upsert_trades(t_objs)
        store.save_features(f_obj)

    store.close()

    out_path = Path("data/experiment_wallets.json")
    out_path.parent.mkdir(parents=True, exist_ok=True)
    summary = {
        "generated_at_ms": int(time.time() * 1000),
        "source": "Hyperliquid Public Leaderboard + Info API (No Registration)",
        "scanned_candidates": len(candidates),
        "analyzed_with_fills": len(analyzed),
        "wallets": selected,
    }
    out_path.write_text(json.dumps(summary, indent=2), encoding="utf-8")

    print("[4/4] Experiment complete! Summary of 5 addresses:")
    for idx, item in enumerate(selected, 1):
        w = item["wallet"]
        ft = item["features"]
        assets_str = ", ".join(f"{a['asset']} (${a['notional_usd']:,.0f})" for a in item["top_assets"][:3])
        print(
            f"  #{idx} {w['address']} | {w['label'].upper():5s} | {ft['freq_tier']:4s} ({ft['orders_per_day']:,.0f}/day) | "
            f"Bot={ft['bot_score']:.2f} Qual={ft['quality_score']:.1f} | "
            f"Orders={ft['unique_orders']}/{ft['sample_trades']} | "
            f"Span={ft['span_hours']:.1f}h | Cloid={ft['cloid_ratio']:.0%} Maker={ft['maker_ratio']:.0%} | "
            f"Top: {assets_str}"
        )
    return summary


if __name__ == "__main__":
    run_sandbox_experiment()
