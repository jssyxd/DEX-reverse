/**
 * Pure conversion of a decoded EVM receipt analysis into a stable,
 * deterministic swap-evidence record.
 *
 * No clock is read here: the record carries only facts derived from the
 * analysis, and its `evidenceHash` is a SHA-256 over the canonical JSON of
 * those facts (sorted object keys, arrays in order). Callers that persist
 * the record may stamp storage time in the store, not in the evidence body.
 */
import { createHash } from "node:crypto";
import type { Network } from "../chains";
import type {
  DecodedSwap,
  DecodedTransfer,
  ExchangeRate,
  ReceiptAnalysis,
  ReceiptLeg,
  WalletResolution,
} from "./receipt";

export { selectReceiptWallet } from "./receipt";
export type { WalletResolution } from "./receipt";

export interface ReceiptEvidenceRecord {
  network: Network;
  txHash: string;
  blockNumber: number | null;
  wallet: string | null;
  walletResolution: WalletResolution;
  action: ReceiptAnalysis["action"];
  status: ReceiptAnalysis["status"];
  legs: ReceiptLeg[];
  transfers: DecodedTransfer[];
  swaps: DecodedSwap[];
  exchangeRate: ExchangeRate | null;
  source: "receipt";
  confidence: number;
  evidenceHash?: string;
}

/** Schema alias: the same record is both a receipt and a swap evidence item. */
export type SwapEvidenceRecord = ReceiptEvidenceRecord;

function confidenceFor(analysis: ReceiptAnalysis): number {
  if (analysis.status !== "success") return 0;
  if (analysis.wallet === null) return 0;
  const strongWallet =
    analysis.walletResolution === "explicit" ||
    analysis.walletResolution === "transaction_from";
  if (analysis.action === "swap") {
    let score = 0.6;
    if (
      analysis.swaps.length > 0 &&
      analysis.swaps.every((swap) => swap.token0 !== null && swap.token1 !== null)
    ) {
      score += 0.2;
    }
    if (analysis.exchangeRate !== null) score += 0.1;
    if (strongWallet) score += 0.1;
    return Math.round(score * 100) / 100;
  }
  if (analysis.action === "transfer_in" || analysis.action === "transfer_out") {
    return strongWallet ? 0.8 : 0.6;
  }
  return 0.1;
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entryValue]) => entryValue !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const sorted: Record<string, unknown> = {};
    for (const [key, entryValue] of entries) {
      sorted[key] = canonicalValue(entryValue);
    }
    return sorted;
  }
  return value;
}

/** Stable JSON: object keys sorted recursively, arrays in original order. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalValue(value));
}

/** SHA-256 hex of the canonical JSON, excluding any existing `evidenceHash`. */
export function computeEvidenceHash(
  record: Omit<ReceiptEvidenceRecord, "evidenceHash"> | ReceiptEvidenceRecord,
): string {
  const { evidenceHash: _ignored, ...rest } = record as ReceiptEvidenceRecord;
  return createHash("sha256").update(canonicalJson(rest)).digest("hex");
}

export function buildReceiptEvidence(analysis: ReceiptAnalysis): ReceiptEvidenceRecord {
  const base: Omit<ReceiptEvidenceRecord, "evidenceHash"> = {
    network: analysis.network,
    txHash: analysis.txHash,
    blockNumber: analysis.blockNumber,
    wallet: analysis.wallet,
    walletResolution: analysis.walletResolution,
    action: analysis.action,
    status: analysis.status,
    legs: analysis.legs,
    transfers: analysis.transfers,
    swaps: analysis.swaps,
    exchangeRate: analysis.exchangeRate,
    source: "receipt",
    confidence: confidenceFor(analysis),
  };
  return { ...base, evidenceHash: computeEvidenceHash(base) };
}

/** Deterministic JSON string for persisting or printing one evidence record. */
export function serializeReceiptEvidence(record: ReceiptEvidenceRecord): string {
  return canonicalJson(record);
}

/** Idempotence key: `(network, txHash, wallet)`. */
export function receiptEvidenceKey(
  record: Pick<ReceiptEvidenceRecord, "network" | "txHash" | "wallet">,
): string {
  return `${record.network}:${record.txHash}:${record.wallet ?? ""}`;
}
