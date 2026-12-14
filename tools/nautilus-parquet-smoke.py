"""
Smoke test: read the governed parquet catalog in W:/database with
nautilus_trader and build typed TradeTick objects.

Run from Windows with the system python (nautilus_trader is installed there):

    python tools/nautilus-parquet-smoke.py
"""
import pyarrow.parquet as pq

import nautilus_trader
from nautilus_trader.model.data import TradeTick
from nautilus_trader.model.enums import AggressorSide
from nautilus_trader.model.identifiers import InstrumentId, TradeId
from nautilus_trader.model.objects import Price, Quantity

DATABASE = "W:/database"
TRADES = f"{DATABASE}/02_governed_lake/crypto_hft/AKE-USDT-SWAP/trades_governed.parquet"
ORDERBOOK = f"{DATABASE}/02_governed_lake/crypto_hft/AKE-USDT-SWAP/orderbook_governed.parquet"


def main() -> None:
    print("nautilus_trader", nautilus_trader.__version__)

    trades = pq.read_table(TRADES).to_pandas()
    instrument = InstrumentId.from_str("AKE-USDT-SWAP.BINANCE")
    ticks: list[TradeTick] = []
    for _, row in trades.head(5).iterrows():
        ts_ns = int(row["event_time"]) * 1_000_000  # millis to nanos
        side = AggressorSide.SELLER if bool(row["is_buyer_maker"]) else AggressorSide.BUYER
        ticks.append(
            TradeTick(
                instrument_id=instrument,
                price=Price.from_str(str(row["price"])),
                size=Quantity.from_str(str(row["quantity"])),
                aggressor_side=side,
                trade_id=TradeId(str(row["trade_id"])),
                ts_event=ts_ns,
                ts_init=ts_ns,
            ),
        )
    print(f"built {len(ticks)} TradeTicks from {len(trades)} trade rows")
    print("last:", ticks[-1])

    orderbook = pq.read_table(ORDERBOOK).to_pandas()
    print("orderbook rows", len(orderbook), orderbook["event_type"].value_counts().to_dict())


if __name__ == "__main__":
    main()
