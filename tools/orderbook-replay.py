"""
Replay the governed orderbook Parquet in W:/database: build the book from the
snapshot and apply the incremental updates, then report the best bid and ask
at a few checkpoints. Proves the orderbook lake is usable for backtests.

Run from Windows: python tools/orderbook-replay.py
"""
import pyarrow.parquet as pq
import pandas as pd

DATABASE = "W:/database"
ORDERBOOK = f"{DATABASE}/02_governed_lake/crypto_hft/AKE-USDT-SWAP/orderbook_governed.parquet"


def main() -> None:
    ob = pq.read_table(ORDERBOOK).to_pandas()
    snapshot = ob[ob["event_type"] == "snapshot"]
    updates = ob[ob["event_type"] == "update"]

    bids: dict[float, float] = {}
    asks: dict[float, float] = {}
    for _, row in snapshot.iterrows():
        book = bids if row["side"] == "bid" else asks
        book[float(row["price"])] = float(row["quantity"])

    def best(book: dict[float, float]) -> float | None:
        return max(book, key=book.get) if book else None

    print(f"snapshot: {len(snapshot)} rows, bids {len(bids)}, asks {len(asks)}")
    print(f"initial best bid {best(bids)} ask {best(asks)}")

    checkpoints = {1000, 10000, 50000, len(updates) - 1}
    for i, (_, row) in enumerate(updates.iterrows()):
        book = bids if row["side"] == "bid" else asks
        price = float(row["price"])
        quantity = float(row["quantity"])
        if quantity == 0:
            book.pop(price, None)
        else:
            book[price] = quantity
        if i in checkpoints:
            spread = (best(asks) or 0) - (best(bids) or 0)
            print(
                f"update {i}: best bid {best(bids)} ask {best(asks)} "
                f"spread {spread:.5f} depth bids {len(bids)} asks {len(asks)}",
            )


if __name__ == "__main__":
    main()
