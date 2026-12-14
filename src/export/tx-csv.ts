/**
 * The detailed per-wallet transaction record, exported as CSV.
 *
 * A projection over the rows the store already assembles (`Store.listTrades`),
 * one file per network and address. No network is touched here, so the export
 * is deterministic for a given database.
 */
import type { Address, Network, Pairing, SourceId } from "../domain/types";
import type { TradeRecord } from "../domain/types";
import type { Store } from "../store/store";
import { mkdirSync } from "node:fs";

/** One flattened row of a wallet's transaction record, one row per leg. */
export interface TxCsvRow {
  network: Network;
  wallet: Address;
  txHash: string;
  blockNumber: number;
  blockTimestampIso: string;
  method: string;
  nonce: string;
  direction: "in" | "out" | "";
  token: string;
  symbol: string;
  decimals: number;
  amountBaseUnits: string;
  amountHuman: string;
  usdValue: string;
  feeNative: string;
  gasPrice: string;
  gasUsed: string;
  side: string;
  pairing: Pairing;
  source: SourceId;
}

/** The CSV columns in emission order. */
export const TX_CSV_HEADER = [
  "network",
  "address",
  "tx_hash",
  "block_number",
  "block_timestamp",
  "method",
  "nonce",
  "direction",
  "token",
  "symbol",
  "decimals",
  "amount_base_units",
  "amount_human",
  "usd_value",
  "fee_native",
  "gas_price",
  "gas_used",
  "side",
  "pairing",
  "source",
] as const;

/** Render base units at a given decimals, dropping trailing zeros. */
export function formatHumanAmount(amountBaseUnits: bigint, decimals: number): string {
  if (decimals <= 0) return amountBaseUnits.toString();
  const scale = 10n ** BigInt(decimals);
  const whole = amountBaseUnits / scale;
  let frac = (amountBaseUnits % scale).toString().padStart(decimals, "0");
  frac = frac.replace(/0+$/, "");
  return frac === "" ? whole.toString() : `${whole}.${frac}`;
}

/** Flatten one trade into rows. A legless trade still yields one row. */
export function tradeToCsvRows(trade: TradeRecord): TxCsvRow[] {
  const base: Omit<TxCsvRow, "direction" | "token" | "symbol" | "decimals" | "amountBaseUnits" | "amountHuman" | "usdValue"> = {
    network: trade.network,
    wallet: trade.wallet,
    txHash: trade.txHash,
    blockNumber: trade.blockNumber,
    blockTimestampIso: new Date(trade.blockTimestamp * 1000).toISOString(),
    method: trade.method ?? "",
    nonce: trade.nonce?.toString() ?? "",
    feeNative: trade.feeNative?.toString() ?? "",
    gasPrice: trade.gasPrice?.toString() ?? "",
    gasUsed: trade.gasUsed?.toString() ?? "",
    side: trade.side ?? "",
    pairing: trade.pairing,
    source: trade.source,
  };

  if (trade.legs.length === 0) {
    return [{
      ...base,
      direction: "",
      token: "",
      symbol: "",
      decimals: 0,
      amountBaseUnits: "",
      amountHuman: "",
      usdValue: "",
    }];
  }

  return trade.legs.map((leg) => ({
    ...base,
    direction: leg.direction,
    token: leg.token ?? "<native>",
    symbol: leg.symbol ?? "",
    decimals: leg.decimals,
    amountBaseUnits: leg.amountBaseUnits.toString(),
    amountHuman: formatHumanAmount(leg.amountBaseUnits, leg.decimals),
    usdValue: leg.usdValue === null ? "" : leg.usdValue.toString(),
  }));
}

/** Quote a CSV field when it contains a comma, quote, or newline. */
export function escapeCsv(field: string): string {
  if (/[",\n\r]/.test(field)) {
    return '"' + field.replaceAll('"', '""') + '"';
  }
  return field;
}

/** Serialize one row to a CSV line in `TX_CSV_HEADER` order. */
function rowToCsv(row: TxCsvRow): string {
  return [
    row.network,
    row.wallet,
    row.txHash,
    row.blockNumber,
    row.blockTimestampIso,
    row.method,
    row.nonce,
    row.direction,
    row.token,
    row.symbol,
    row.decimals,
    row.amountBaseUnits,
    row.amountHuman,
    row.usdValue,
    row.feeNative,
    row.gasPrice,
    row.gasUsed,
    row.side,
    row.pairing,
    row.source,
  ]
    .map((value) => escapeCsv(String(value)))
    .join(",");
}

/** Serialize rows to CSV text with a header line. */
export function toCsv(rows: TxCsvRow[]): string {
  const header = TX_CSV_HEADER.join(",");
  const body = rows.map(rowToCsv);
  return [header, ...body].join("\n") + "\n";
}

/** Export one wallet's full record to `<outDir>/<network>__<address>.csv`. */
export async function exportWalletCsv(
  store: Store,
  network: Network,
  wallet: Address,
  outDir: string,
): Promise<{ path: string; rows: number }> {
  const trades = store.listTrades(network, wallet);
  const rows = trades.flatMap(tradeToCsvRows);
  mkdirSync(outDir, { recursive: true });
  const path = `${outDir}/${network}__${wallet}.csv`;
  await Bun.write(path, toCsv(rows));
  return { path, rows: rows.length };
}
