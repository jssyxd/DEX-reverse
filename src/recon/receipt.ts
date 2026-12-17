/**
 * Pure EVM receipt/log decoder for same-transaction trade reconstruction.
 *
 * The decoder works only on receipt logs: ERC-20 transfers, Uniswap V2 and
 * V3 swap events. It computes the wallet's net token deltas, assigns pool
 * tokens to swap events by matching transfer amounts, and attaches an
 * exchange rate when the caller supplies token decimals.
 */
import type { Network } from "../chains";
import type { TokenAddress } from "../domain/types";
import { isStableToken } from "./enrich";

export const TRANSFER_TOPIC =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
export const UNISWAP_V2_SWAP_TOPIC =
  "0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822";
export const UNISWAP_V3_SWAP_TOPIC =
  "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67";

const WORD_HEX = 64;

export interface RawReceiptLog {
  address: string;
  topics: string[];
  data: string;
  logIndex?: number;
}

export interface EvmReceipt {
  transactionHash: string;
  blockNumber: string;
  status?: string;
  logs: RawReceiptLog[];
  /** Transaction sender (`from`), when the receipt source provides it. */
  from?: string;
}

export interface DecodedTransfer {
  token: string;
  from: string;
  to: string;
  amountBaseUnits: string;
  logIndex: number;
}

export interface DecodedSwap {
  protocol: "uniswap-v2" | "uniswap-v3";
  pool: string;
  /** Signed pool balance delta: positive = pool received, negative = pool sent. */
  amount0: string;
  amount1: string;
  token0: string | null;
  token1: string | null;
  logIndex: number;
}

export interface ReceiptLeg {
  direction: "in" | "out";
  token: string;
  amountBaseUnits: string;
}

export interface ExchangeRate {
  inToken: string;
  outToken: string;
  inAmountHuman: string;
  outAmountHuman: string;
  outPerIn: number;
  /** USD per one human unit of the incoming token, when the outgoing leg is a verified stablecoin. */
  usdPerIn: number | null;
  /** USD per one human unit of the outgoing token, when the incoming leg is a verified stablecoin. */
  usdPerOut: number | null;
}

export type WalletResolution =
  | "explicit"
  | "transaction_from"
  | "transfer_participant"
  | "ambiguous"
  | "none";

export interface ReceiptAnalysis {
  network: Network;
  txHash: string;
  blockNumber: number | null;
  status: "success" | "reverted" | "unknown";
  wallet: string | null;
  /** How `wallet` was chosen, or why it is null. */
  walletResolution: WalletResolution;
  action: "swap" | "transfer_in" | "transfer_out" | "wrap_unwrap" | "unknown";
  legs: ReceiptLeg[];
  transfers: DecodedTransfer[];
  swaps: DecodedSwap[];
  exchangeRate: ExchangeRate | null;
}

interface PoolSwapRaw {
  protocol: "uniswap-v2" | "uniswap-v3";
  pool: string;
  amount0: bigint;
  amount1: bigint;
  received0: bigint;
  sent0: bigint;
  received1: bigint;
  sent1: bigint;
  logIndex: number;
}


function isHexData(value: string): boolean {
  return /^0x[0-9a-fA-F]*$/.test(value);
}

function normalizeAddress(value: string): string | null {
  if (!/^0x[0-9a-fA-F]{40}$/.test(value)) return null;
  return value.toLowerCase();
}

export interface WalletSelectionInput {
  wallet?: string | null;
  transactionFrom?: string | null;
  transfers?: ReadonlyArray<Pick<DecodedTransfer, "from" | "to">>;
}

export interface WalletSelection {
  wallet: string | null;
  walletResolution: WalletResolution;
}

/**
 * Choose the wallet an analysis belongs to without guessing.
 *
 * Explicit wallet wins; otherwise the transaction sender is used when the
 * receipt provides one; otherwise the first transfer's participants are used
 * only when they identify one address. Conflicting participants return a
 * null wallet marked `ambiguous`.
 */
export function selectReceiptWallet(input: WalletSelectionInput): WalletSelection {
  if (input.wallet !== undefined && input.wallet !== null) {
    const explicit = normalizeAddress(input.wallet);
    if (explicit !== null) {
      return { wallet: explicit, walletResolution: "explicit" };
    }
  }
  const transactionFrom = normalizeAddress(input.transactionFrom ?? "");
  if (transactionFrom !== null) {
    return { wallet: transactionFrom, walletResolution: "transaction_from" };
  }
  const first = input.transfers?.[0];
  if (first !== undefined) {
    const participants = new Set<string>();
    const from = normalizeAddress(first.from);
    const to = normalizeAddress(first.to);
    if (from !== null) participants.add(from);
    if (to !== null) participants.add(to);
    if (participants.size === 1) {
      return {
        wallet: [...participants][0]!,
        walletResolution: "transfer_participant",
      };
    }
    return { wallet: null, walletResolution: "ambiguous" };
  }
  return { wallet: null, walletResolution: "none" };
}

function paddedAddress(topic: string): string | null {
  if (!isHexData(topic) || topic.length < 66) return null;
  return normalizeAddress(`0x${topic.slice(26, 66)}`);
}

function word(data: string, index: number): string | null {
  const start = 2 + index * WORD_HEX;
  const end = start + WORD_HEX;
  if (data.length < end) return null;
  return data.slice(start, end);
}

function unsignedWord(value: string): bigint {
  return BigInt(`0x${value}`);
}

function signedWord(value: string): bigint {
  const parsed = BigInt(`0x${value}`);
  const limit = 1n << 255n;
  return parsed >= limit ? parsed - (1n << 256n) : parsed;
}

function parseTransfer(log: RawReceiptLog, logIndex: number): DecodedTransfer | null {
  if (log.topics.length < 3) return null;
  if (log.topics[0]?.toLowerCase() !== TRANSFER_TOPIC) return null;
  const token = normalizeAddress(log.address);
  const from = paddedAddress(log.topics[1] ?? "");
  const to = paddedAddress(log.topics[2] ?? "");
  const value = word(log.data, 0);
  if (token === null || from === null || to === null || value === null) return null;
  const amount = unsignedWord(value);
  if (amount <= 0n) return null;
  return {
    token,
    from,
    to,
    amountBaseUnits: amount.toString(),
    logIndex,
  };
}

function parseV2Swap(log: RawReceiptLog, logIndex: number): PoolSwapRaw | null {
  if (log.topics[0]?.toLowerCase() !== UNISWAP_V2_SWAP_TOPIC) return null;
  const pool = normalizeAddress(log.address);
  if (pool === null) return null;
  const four = [0, 1, 2, 3].map((index) => word(log.data, index));
  if (four.some((value) => value === null)) return null;
  const [amount0In, amount1In, amount0Out, amount1Out] = four.map((value) =>
    unsignedWord(value!),
  ) as [bigint, bigint, bigint, bigint];
  return {
    protocol: "uniswap-v2",
    pool,
    amount0: amount0In - amount0Out,
    amount1: amount1In - amount1Out,
    received0: amount0In,
    sent0: amount0Out,
    received1: amount1In,
    sent1: amount1Out,
    logIndex,
  };
}

function parseV3Swap(log: RawReceiptLog, logIndex: number): PoolSwapRaw | null {
  if (log.topics[0]?.toLowerCase() !== UNISWAP_V3_SWAP_TOPIC) return null;
  const pool = normalizeAddress(log.address);
  if (pool === null) return null;
  const amount0Word = word(log.data, 0);
  const amount1Word = word(log.data, 1);
  if (amount0Word === null || amount1Word === null) return null;
  const amount0 = signedWord(amount0Word);
  const amount1 = signedWord(amount1Word);
  return {
    protocol: "uniswap-v3",
    pool,
    amount0,
    amount1,
    received0: amount0 > 0n ? amount0 : 0n,
    sent0: amount0 < 0n ? -amount0 : 0n,
    received1: amount1 > 0n ? amount1 : 0n,
    sent1: amount1 < 0n ? -amount1 : 0n,
    logIndex,
  };
}

function poolTokenForAmount(
  transfers: DecodedTransfer[],
  pool: string,
  received: bigint,
  sent: bigint,
): string | null {
  const candidates: string[] = [];
  if (received > 0n) {
    for (const transfer of transfers) {
      if (
        transfer.to === pool &&
        BigInt(transfer.amountBaseUnits) === received
      ) {
        candidates.push(transfer.token);
      }
    }
  }
  if (sent > 0n) {
    for (const transfer of transfers) {
      if (
        transfer.from === pool &&
        BigInt(transfer.amountBaseUnits) === sent
      ) {
        candidates.push(transfer.token);
      }
    }
  }
  const unique = [...new Set(candidates)];
  return unique.length === 1 ? unique[0]! : null;
}

function formatHuman(amountBaseUnits: string, decimals: number): string {
  if (!Number.isSafeInteger(decimals) || decimals < 0) return "0";
  const value = BigInt(amountBaseUnits);
  const negative = value < 0n;
  const absolute = negative ? -value : value;
  const digits = absolute.toString();
  if (decimals === 0) return `${negative ? "-" : ""}${digits}`;
  const padded = digits.padStart(decimals + 1, "0");
  const whole = padded.slice(0, -decimals);
  const fraction = padded.slice(-decimals).replace(/0+$/, "");
  const sign = negative ? "-" : "";
  return fraction === "" ? `${sign}${whole}` : `${sign}${whole}.${fraction}`;
}

function exchangeRateFor(
  network: Network,
  legs: ReceiptLeg[],
  decimals: Record<string, number>,
): ExchangeRate | null {
  if (legs.length !== 2) return null;
  const incoming = legs.find((leg) => leg.direction === "in");
  const outgoing = legs.find((leg) => leg.direction === "out");
  if (incoming === undefined || outgoing === undefined) return null;
  const inDecimals = decimals[incoming.token];
  const outDecimals = decimals[outgoing.token];
  if (
    inDecimals === undefined ||
    outDecimals === undefined ||
    inDecimals < 0 ||
    outDecimals < 0
  ) {
    return null;
  }
  const inHumanText = formatHuman(incoming.amountBaseUnits, inDecimals);
  const outHumanText = formatHuman(outgoing.amountBaseUnits, outDecimals);
  const inHuman = Number(inHumanText);
  const outHuman = Number(outHumanText);
  if (!(inHuman > 0) || !(outHuman > 0)) return null;
  const outPerIn = outHuman / inHuman;
  const inStable = isStableToken(network, incoming.token as TokenAddress);
  const outStable = isStableToken(network, outgoing.token as TokenAddress);
  return {
    inToken: incoming.token,
    outToken: outgoing.token,
    inAmountHuman: inHumanText,
    outAmountHuman: outHumanText,
    outPerIn,
    usdPerIn: outStable ? outPerIn : null,
    usdPerOut: inStable ? inHuman / outHuman : null,
  };
}

export function analyzeReceipt(input: {
  network: Network;
  txHash: string;
  wallet?: string | null;
  receipt: EvmReceipt;
  decimals?: Record<string, number>;
}): ReceiptAnalysis {
  const { network, txHash, receipt } = input;
  const rawLogs = receipt.logs ?? [];
  const reverted = receipt.status?.toLowerCase() === "0x0";
  const status: ReceiptAnalysis["status"] =
    reverted ? "reverted" : receipt.status?.toLowerCase() === "0x1" ? "success" : "unknown";
  const blockNumber = receipt.blockNumber?.startsWith("0x")
    ? Number.parseInt(receipt.blockNumber, 16)
    : null;

  if (reverted) {
    const selection = selectReceiptWallet({
      wallet: input.wallet,
      transactionFrom: receipt.from,
    });
    return {
      network,
      txHash,
      blockNumber: Number.isFinite(blockNumber) ? blockNumber : null,
      status,
      wallet: selection.wallet,
      walletResolution: selection.walletResolution,
      action: "unknown",
      legs: [],
      transfers: [],
      swaps: [],
      exchangeRate: null,
    };
  }

  const transfers: DecodedTransfer[] = [];
  const rawSwaps: PoolSwapRaw[] = [];
  rawLogs.forEach((log, fallbackIndex) => {
    const logIndex = log.logIndex ?? fallbackIndex;
    const transfer = parseTransfer(log, logIndex);
    if (transfer !== null) {
      transfers.push(transfer);
      return;
    }
    const swap = parseV2Swap(log, logIndex) ?? parseV3Swap(log, logIndex);
    if (swap !== null) rawSwaps.push(swap);
  });

  const swaps: DecodedSwap[] = rawSwaps.map((swap) => ({
    protocol: swap.protocol,
    pool: swap.pool,
    amount0: swap.amount0.toString(),
    amount1: swap.amount1.toString(),
    token0: poolTokenForAmount(transfers, swap.pool, swap.received0, swap.sent0),
    token1: poolTokenForAmount(transfers, swap.pool, swap.received1, swap.sent1),
    logIndex: swap.logIndex,
  }));

  const selection = selectReceiptWallet({
    wallet: input.wallet,
    transactionFrom: receipt.from,
    transfers,
  });
  const wallet = selection.wallet;

  const legs: ReceiptLeg[] = [];
  if (wallet !== null) {
    const totals = new Map<string, { in: bigint; out: bigint }>();
    for (const transfer of transfers) {
      const amount = BigInt(transfer.amountBaseUnits);
      const entry = totals.get(transfer.token) ?? { in: 0n, out: 0n };
      if (transfer.to === wallet) entry.in += amount;
      if (transfer.from === wallet) entry.out += amount;
      totals.set(transfer.token, entry);
    }
    const sortedTokens = [...totals.keys()].sort();
    for (const token of sortedTokens) {
      const { in: inAmount, out: outAmount } = totals.get(token)!;
      if (inAmount > outAmount) {
        legs.push({
          direction: "in",
          token,
          amountBaseUnits: (inAmount - outAmount).toString(),
        });
      } else if (outAmount > inAmount) {
        legs.push({
          direction: "out",
          token,
          amountBaseUnits: (outAmount - inAmount).toString(),
        });
      }
    }
  }
  const inLegs = legs.filter((leg) => leg.direction === "in");
  const outLegs = legs.filter((leg) => leg.direction === "out");
  legs.sort((a, b) => {
    if (a.direction !== b.direction) return a.direction === "in" ? -1 : 1;
    return a.token < b.token ? -1 : a.token > b.token ? 1 : 0;
  });
  let action: ReceiptAnalysis["action"] = "unknown";
  if (inLegs.length > 0 && outLegs.length > 0) action = "swap";
  else if (inLegs.length > 0) action = "transfer_in";
  else if (outLegs.length > 0) action = "transfer_out";
  const exchangeRate = wallet === null || action !== "swap"
    ? null
    : exchangeRateFor(network, legs, input.decimals ?? {});

  return {
    network,
    txHash,
    blockNumber: Number.isFinite(blockNumber) ? blockNumber : null,
    status,
    wallet,
    walletResolution: selection.walletResolution,
    action,
    legs,
    transfers,
    swaps,
    exchangeRate,
  };
}

function shortHex(value: string): string {
  return value.length > 14 ? `${value.slice(0, 8)}…${value.slice(-4)}` : value;
}

export function renderReceiptLogLine(analysis: ReceiptAnalysis): string {
  const wallet = analysis.wallet === null ? "-" : shortHex(analysis.wallet);
  const legs = analysis.legs
    .map((leg) => `${leg.direction} ${shortHex(leg.token)} ${leg.amountBaseUnits}`)
    .join(" ; ");
  const rate = analysis.exchangeRate;
  const rateText =
    rate === null
      ? "price=-"
      : `outPerIn=${rate.outPerIn} usdPerIn=${rate.usdPerIn ?? "-"} usdPerOut=${rate.usdPerOut ?? "-"}`;
  return `[receipt] ${analysis.network} ${wallet} tx=${shortHex(analysis.txHash)} action=${analysis.action} status=${analysis.status} legs=${legs === "" ? "-" : legs} swaps=${analysis.swaps.length} ${rateText}`;
}

export function parseDecimalsArg(value: string | undefined): Record<string, number> {
  const result: Record<string, number> = {};
  if (value === undefined || value.trim() === "") return result;
  for (const part of value.split(",")) {
    const [rawToken, rawDecimals] = part.split("=");
    const token = rawToken?.trim().toLowerCase();
    const decimals = Number(rawDecimals?.trim());
    if (token === undefined || token === "" || !token.startsWith("0x")) {
      throw new Error(`invalid --decimals entry: ${part}`);
    }
    if (!Number.isSafeInteger(decimals) || decimals < 0) {
      throw new Error(`invalid --decimals entry: ${part}`);
    }
    result[token] = decimals;
  }
  return result;
}
