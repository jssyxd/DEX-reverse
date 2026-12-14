"""
Convert the governed orderbook Parquet for AKE-USDT-SWAP into an hftbacktest
feed and run a minimal market-making backtest.

Run inside WSL with the hftbacktest venv:
    ~/projects/venv-hftbacktest/bin/python tools/hftbacktest-ake.py
"""
import numpy as np
import pyarrow.parquet as pq

from hftbacktest import (
    BacktestAsset,
    HashMapMarketDepthBacktest,
    BUY_EVENT,
    SELL_EVENT,
    DEPTH_EVENT,
    EXCH_EVENT,
    GTC,
    LIMIT,
    event_dtype,
)

PARQUET = "/mnt/w/database/02_governed_lake/crypto_hft/AKE-USDT-SWAP/orderbook_governed.parquet"
OUT = "/mnt/w/database/hft_ake.npy"


def depth_events(rows: np.ndarray) -> np.ndarray:
    """Vectorize side, price, quantity, and timestamp into depth events."""
    events = np.empty(len(rows), dtype=event_dtype)
    is_bid = rows["side"] == "bid"
    events["ev"] = DEPTH_EVENT | EXCH_EVENT
    events["ev"][is_bid] |= BUY_EVENT
    events["ev"][~is_bid] |= SELL_EVENT
    ts_ns = rows["event_time"].astype(np.int64) * 1_000_000
    events["exch_ts"] = ts_ns
    events["local_ts"] = ts_ns
    events["px"] = rows["price"]
    events["qty"] = rows["quantity"]
    return events


def convert() -> np.ndarray:
    ob = pq.read_table(PARQUET).to_pandas().to_records(index=False)
    snapshot = ob[ob["event_type"] == "snapshot"]
    updates = ob[ob["event_type"] == "update"]

    snap_events = depth_events(snapshot)
    snap_events["exch_ts"] = 0
    snap_events["local_ts"] = 0
    data = np.concatenate([snap_events, depth_events(updates)])
    np.save(OUT, data)
    return data


def main() -> None:
    data = convert()
    print(f"feed: {len(data)} events")

    asset = (
        BacktestAsset()
        .data([OUT])
        .linear_asset(1.0)
        .constant_order_latency(0, 0)
        .risk_adverse_queue_model()
        .no_partial_fill_exchange()
        .trading_value_fee_model(0.0002, 0.0007)
        .tick_size(0.00001)
        .lot_size(1.0)
    )
    hbt = HashMapMarketDepthBacktest([asset])

    order_id = 0
    steps = 0
    while hbt.elapse(60_000_000_000) == 0:  # one minute per step
        steps += 1
        depth = hbt.depth(0)
        if depth.best_bid is None or depth.best_ask is None:
            continue
        if abs(hbt.position(0)) < 1:
            order_id += 1
            hbt.submit_buy_order(0, order_id, depth.best_bid, 1, GTC, LIMIT, False)
            order_id += 1
            hbt.submit_sell_order(0, order_id, depth.best_ask, 1, GTC, LIMIT, False)

    state = hbt.state_values(0)
    print(
        f"steps {steps}, position {state.position}, balance {state.balance}, "
        f"fee {state.fee}, trades {state.num_trades}",
    )


if __name__ == "__main__":
    main()
