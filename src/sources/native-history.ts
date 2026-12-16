/**
 * EVM native-coin movement fetcher.
 *
 * Recovers a wallet's native coin movements from two independent kinds of
 * source and merges them:
 *
 * 1. Internal transactions (contract-mediated value moves) from the keyed /
 *    keyless provider ladder: Etherscan V2 -> keyless Etherscan MCP ->
 *    Blockscout -> Routescan. The first provider that returns a complete
 *    stream wins; every earlier failure is recorded, never swallowed.
 * 2. Direct `tx.value` movements for a caller-supplied list of transaction
 *    hashes, read from a batched public JSON-RPC `eth_getTransactionByHash`.
 *
 * Solana is out of scope for this module: it returns an empty result with
 * no error so the ladder stays EVM-only.
 */
import type { Address, Network, TxHash } from "../domain/types";
import { parseAddress, parseTxHash } from "../domain/ids";
import { BLOCKSCOUT_HOSTS, PUBLIC_RPC_URLS } from "../chains";
import {
  ETHERSCAN_CHAIN_IDS,
  ETHERSCAN_MAX_PAGES_PER_WINDOW,
  ETHERSCAN_MCP_URL,
  ETHERSCAN_PAGE_SIZE,
  parseMcpBody,
} from "./etherscan-mcp";
import { ROUTESCAN_CHAIN_IDS } from "./routescan";
import { SourceError } from "./ports";

const ETHERSCAN_V2_URL = "https://api.etherscan.io/v2/api";
const ROUTESCAN_BASE = "https://api.routescan.io/v2/network/mainnet/evm";
const DEFAULT_INTERVAL_MS = 200;
const DEFAULT_RPC_INTERVAL_MS = 250;
const DEFAULT_RPC_BATCH_SIZE = 100;
const MAX_RPC_BATCH_SIZE_ENV = 500;
const RPC_ABORT_MIN_CHUNK = 20;
const DEFAULT_MAX_PAGES = 50;
const MAX_ATTEMPTS = 3;
const RPC_RETRY_BASE_MS = 500;

export interface NativeTransferTick {
  network: Network;
  wallet: Address;
  txHash: TxHash;
  blockNumber: number;
  /** Unix seconds; null when the source (public RPC tx-by-hash) did not provide it. */
  blockTimestamp: number | null;
  from: string; // normalized: lowercase for EVM hex
  to: string;
  valueBaseUnits: bigint;
  isError: boolean;
  source: string; // "etherscan-v2" | "etherscan-mcp" | "blockscout" | "routescan" | "rpc"
}

export interface NativeHistoryResult {
  transfers: NativeTransferTick[];
  /** Providers that answered (e.g. ["etherscan-v2","rpc"]). */
  sources: string[];
  /** Non-fatal provider errors encountered while trying the ladder. */
  errors: string[];
  /**
   * True when one internal provider (V2/MCP/Blockscout/Routescan) returned a
   * complete stream (including a legitimate empty stream), or when Solana
   * returned its empty result. False when every internal provider failed.
   */
  internalComplete: boolean;
}

export interface NativeHistoryOptions {
  etherscanApiKey?: string;
  /** Injectable fetch for HTTP providers (default global fetch). */
  fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  /** Injectable per-provider calls for tests (bypass network); optional. */
  v2FetchEnvelope?: (url: string) => Promise<unknown>;
  mcpCallTool?: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  /** Pacing overrides in ms. */
  mcpMinIntervalMs?: number;
  v2MinIntervalMs?: number;
  rpcMinIntervalMs?: number;
  blockscoutMinIntervalMs?: number;
  routescanMinIntervalMs?: number;
  /** Max pages per provider wallet stream; default 50. */
  maxPages?: number;
  /** Max batched RPC tx-hash calls; default 100. */
  rpcBatchSize?: number;
}

export interface TxHint {
  txHash: TxHash;
  blockTimestamp: number;
}

type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

type FlatPageState = { page: number; endblock: number | null };

interface SlotClock {
  nextAt: number;
}

// Process-wide pacing clocks, so concurrent wallets share one provider limit.
const v2Slot: SlotClock = { nextAt: 0 };
const mcpSlot: SlotClock = { nextAt: 0 };
const rpcSlot: SlotClock = { nextAt: 0 };
const blockscoutSlot: SlotClock = { nextAt: 0 };
const routescanSlot: SlotClock = { nextAt: 0 };

function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

async function waitForSlot(slot: SlotClock, minIntervalMs: number): Promise<void> {
  if (minIntervalMs <= 0) return;
  const now = Date.now();
  const start = Math.max(now, slot.nextAt);
  slot.nextAt = start + minIntervalMs;
  if (start > now) await sleep(start - now);
}

function envInterval(name: string, fallback: number): number {
  const text = process.env[name];
  if (text === undefined || text.trim() === "") return fallback;
  const raw = Number(text);
  return Number.isFinite(raw) && raw >= 0 ? raw : fallback;
}
function envBatchSize(name: string, fallback: number): number {
  const text = process.env[name];
  if (text === undefined) return fallback;
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return fallback;
  const value = Number(trimmed);
  return Number.isInteger(value) && value >= 1 && value <= MAX_RPC_BATCH_SIZE_ENV
    ? value
    : fallback;
}


function retryBackoff(attempt: number): number {
  return Math.min(2_000, 200 * 2 ** (attempt - 1));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function providerError(provider: string, error: unknown): string {
  return `${provider}: ${errorMessage(error)}`;
}

function detailText(...values: unknown[]): string {
  const parts: string[] = [];
  for (const value of values) {
    if (value === null || value === undefined) continue;
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed !== "") parts.push(trimmed);
    } else if (typeof value === "object") {
      try {
        parts.push(JSON.stringify(value));
      } catch {
        parts.push(String(value));
      }
    } else {
      parts.push(String(value));
    }
  }
  return parts.join(": ");
}

function isRateLimitText(text: string): boolean {
  return /rate limit|max calls|too many|overloaded/i.test(text);
}

function isNoRecordsText(text: string): boolean {
  return /no .* found/i.test(text);
}

function isErrorEnvelopeText(text: string): boolean {
  return (
    isRateLimitText(text) ||
    isHourlyCapText(text) ||
    /not supported|unsupported|invalid|error|failed|forbidden|unauthori[sz]ed|denied|notok/i.test(
      text,
    )
  );
}

function isHourlyCapText(text: string): boolean {
  return (
    /Etherscan API proxy rate limit exceeded|hourly cap/i.test(text) ||
    (/hourly/i.test(text) && /(limit|cap)/i.test(text))
  );
}

function responseStatus(response: Response): number {
  if (typeof response.status === "number") return response.status;
  if (response.ok === false) return 0;
  return 200;
}

function responseOk(response: Response, status: number): boolean {
  if (typeof response.ok === "boolean") return response.ok;
  return status >= 200 && status < 300;
}

async function readResponseText(response: Response): Promise<string> {
  if (typeof response.text === "function") return await response.text();
  if (typeof response.json === "function") return JSON.stringify(await response.json());
  return "";
}

function parseJsonText(text: string, provider: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new SourceError(
      provider,
      `invalid JSON: ${text.slice(0, 200)}`,
      false,
    );
  }
}

function asInteger(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const n = Number(trimmed);
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

function nestedString(value: unknown, key: string): string | null {
  if (typeof value !== "object" || value === null) return null;
  const inner = (value as Record<string, unknown>)[key];
  return typeof inner === "string" && inner !== "" ? inner : null;
}

// ---------------------------------------------------------------------------
// Row parsers.
// ---------------------------------------------------------------------------

/** Parse one flat Etherscan-shaped internal transaction row. */
function parseFlatInternalRow(
  raw: unknown,
  network: Network,
  wallet: Address,
  source: string,
): NativeTransferTick | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const hashRaw = record.hash;
  if (typeof hashRaw !== "string") return null;
  let txHash: TxHash;
  try {
    txHash = parseTxHash(hashRaw, network);
  } catch {
    return null;
  }
  const fromRaw = record.from;
  const toRaw = record.to;
  if (typeof fromRaw !== "string" || typeof toRaw !== "string") return null;
  let from: string;
  let to: string;
  try {
    from = parseAddress(fromRaw, network).toLowerCase();
    to = parseAddress(toRaw, network).toLowerCase();
  } catch {
    return null;
  }
  const valueRaw = record.value;
  if (typeof valueRaw !== "string" || !/^\d+$/.test(valueRaw.trim())) return null;
  let valueBaseUnits: bigint;
  try {
    valueBaseUnits = BigInt(valueRaw.trim());
  } catch {
    return null;
  }
  const blockNumber = asInteger(record.blockNumber);
  const blockTimestamp = asInteger(record.timeStamp);
  if (blockNumber === null || blockTimestamp === null) return null;
  const errCode = record.errCode;
  const hasErrCode =
    typeof errCode === "string"
      ? errCode.trim() !== "" && errCode.trim() !== "0"
      : typeof errCode === "number"
        ? errCode !== 0
        : errCode !== null && errCode !== undefined;
  const isError =
    record.isError === "1" ||
    record.isError === 1 ||
    record.isError === true ||
    hasErrCode;
  return {
    network,
    wallet,
    txHash,
    blockNumber,
    blockTimestamp,
    from,
    to,
    valueBaseUnits,
    isError,
    source,
  };
}

/** Parse one Blockscout v2 internal-transaction item. */
function parseBlockscoutInternalRow(
  raw: unknown,
  network: Network,
  wallet: Address,
): NativeTransferTick | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const hashRaw = record.transaction_hash;
  if (typeof hashRaw !== "string") return null;
  let txHash: TxHash;
  try {
    txHash = parseTxHash(hashRaw, network);
  } catch {
    return null;
  }
  const fromRaw = nestedString(record.from, "hash");
  const toRaw = nestedString(record.to, "hash");
  if (!fromRaw || !toRaw) return null;
  let from: string;
  let to: string;
  try {
    from = parseAddress(fromRaw, network).toLowerCase();
    to = parseAddress(toRaw, network).toLowerCase();
  } catch {
    return null;
  }
  const valueRaw = record.value;
  let valueBaseUnits: bigint | null = null;
  if (typeof valueRaw === "string" && /^\d+$/.test(valueRaw.trim())) {
    try {
      valueBaseUnits = BigInt(valueRaw.trim());
    } catch {
      valueBaseUnits = null;
    }
  } else if (
    typeof valueRaw === "number" &&
    Number.isInteger(valueRaw) &&
    valueRaw >= 0
  ) {
    valueBaseUnits = BigInt(valueRaw);
  }
  if (valueBaseUnits === null) return null;
  const blockNumber = asInteger(record.block_number);
  if (blockNumber === null) return null;
  const timestampRaw = record.timestamp;
  if (typeof timestampRaw !== "string") return null;
  const timestampMs = Date.parse(timestampRaw);
  if (!Number.isFinite(timestampMs)) return null;
  const blockTimestamp = Math.floor(timestampMs / 1000);
  const errField = record.error;
  const hasError =
    typeof errField === "string"
      ? errField !== ""
      : errField !== null && errField !== undefined;
  const isError = record.success === false || hasError;
  return {
    network,
    wallet,
    txHash,
    blockNumber,
    blockTimestamp,
    from,
    to,
    valueBaseUnits,
    isError,
    source: "blockscout",
  };
}

// ---------------------------------------------------------------------------
// Flat Etherscan-compatible envelope handling / pagination.
// ---------------------------------------------------------------------------

function extractV2Rows(
  envelope: unknown,
  onUnsupported: () => void,
): unknown[] {
  if (typeof envelope !== "object" || envelope === null) {
    throw new SourceError(
      "etherscan-v2",
      "unexpected Etherscan V2 response shape",
      false,
    );
  }
  const body = envelope as Record<string, unknown>;
  const status =
    body.status === undefined || body.status === null
      ? undefined
      : String(body.status);
  const result = body.result;
  const message = detailText(
    typeof result === "string" ? result : undefined,
    body.message,
    body.error,
  );

  if (status === "0") {
    const unsupported = /Free API access is not supported|chain not supported|not supported for (this )?chain|not supported on this chain/i;
    if (unsupported.test(message)) {
      onUnsupported();
      throw new SourceError(
        "etherscan-v2",
        message || "Etherscan V2 does not support this chain",
        false,
      );
    }
    if (/no .* found/i.test(message)) return [];
    if (Array.isArray(result) && result.length === 0) return [];
    if (isRateLimitText(message)) {
      throw new SourceError(
        "etherscan-v2",
        message || "Etherscan V2 rate limit",
        true,
        429,
      );
    }
    throw new SourceError("etherscan-v2", message || "Etherscan V2 error", false);
  }

  if (Array.isArray(result)) return result;
  if (typeof result === "string") {
    if (/no .* found/i.test(result) || result.trim() === "") return [];
    if (
      /Free API access is not supported|chain not supported|not supported for (this )?chain|not supported on this chain/i.test(
        message,
      )
    ) {
      onUnsupported();
      throw new SourceError("etherscan-v2", message, false);
    }
    if (isRateLimitText(result)) {
      throw new SourceError("etherscan-v2", result, true, 429);
    }
    throw new SourceError("etherscan-v2", result, false);
  }
  if (result === null || result === undefined) {
    if (/no .* found/i.test(message)) return [];
  }
  throw new SourceError(
    "etherscan-v2",
    message || "unexpected Etherscan V2 response shape",
    false,
  );
}

function nextFlatState(
  rows: unknown[],
  state: FlatPageState,
): FlatPageState | null {
  if (rows.length < ETHERSCAN_PAGE_SIZE) return null;
  if (state.page < ETHERSCAN_MAX_PAGES_PER_WINDOW) {
    return { page: state.page + 1, endblock: state.endblock };
  }
  let minBlock: number | null = null;
  for (const row of rows) {
    if (typeof row !== "object" || row === null) continue;
    const block = asInteger((row as Record<string, unknown>).blockNumber);
    if (block !== null && (minBlock === null || block < minBlock)) minBlock = block;
  }
  if (minBlock === null || minBlock <= 0) return null;
  return { page: 1, endblock: minBlock - 1 };
}

// ---------------------------------------------------------------------------
// MCP envelope handling.
// ---------------------------------------------------------------------------

function isMcpNoRecords(body: Record<string, unknown>): boolean {
  const result = body.result;
  const message = detailText(body.message, body.error);
  if (isErrorEnvelopeText(message)) return false;
  const status =
    body.status === undefined || body.status === null
      ? undefined
      : String(body.status);
  if (Array.isArray(result)) return result.length === 0;
  if (typeof result === "string") {
    if (isNoRecordsText(result)) return true;
    if (result.trim() !== "") return isNoRecordsText(message);
    // Empty result string only counts as no-records when the envelope is not
    // an error: ok must not be false and no error message was seen above.
    if (body.ok === false) return false;
    if (isErrorEnvelopeText(result)) return false;
    if (status === "0") {
      return (
        message.trim() === "" ||
        /^ok$/i.test(message.trim()) ||
        isNoRecordsText(message)
      );
    }
    return true;
  }
  return isNoRecordsText(message);
}

function extractMcpEnvelope(raw: unknown): Record<string, unknown> {
  let value = raw;
  if (typeof value === "string") {
    value = parseMcpBody(value);
  }
  if (typeof value !== "object" || value === null) {
    throw new SourceError("etherscan-mcp", "invalid MCP response", false);
  }
  let envelope = value as Record<string, unknown>;

  const rpcError = envelope.error;
  if (rpcError !== undefined && rpcError !== null) {
    const message =
      typeof rpcError === "string"
        ? rpcError
        : detailText(
            (rpcError as Record<string, unknown>).message,
            rpcError,
          );
    if (isHourlyCapText(message)) {
      throw new SourceError("etherscan-mcp", message, false, 429);
    }
    throw new SourceError(
      "etherscan-mcp",
      message || "MCP error",
      isRateLimitText(message),
      isRateLimitText(message) ? 429 : undefined,
    );
  }

  const resultField = envelope.result;
  if (
    typeof resultField === "object" &&
    resultField !== null &&
    !Array.isArray(resultField) &&
    ("content" in resultField || "isError" in resultField)
  ) {
    const contentResult = resultField as {
      content?: unknown;
      isError?: unknown;
      structuredContent?: unknown;
    };
    if (
      contentResult.isError === true &&
      (!Array.isArray(contentResult.content) ||
        contentResult.content.length === 0)
    ) {
      throw new SourceError("etherscan-mcp", "MCP tool returned an error", false);
    }
    const firstContent = Array.isArray(contentResult.content)
      ? contentResult.content[0]
      : undefined;
    const text =
      typeof firstContent === "object" && firstContent !== null
        ? (firstContent as Record<string, unknown>).text
        : undefined;
    let parsed: unknown;
    if (typeof text === "string") {
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        throw new SourceError(
          "etherscan-mcp",
          `MCP content is not JSON: ${text.slice(0, 200)}`,
          false,
        );
      }
    } else if (
      typeof contentResult.structuredContent === "object" &&
      contentResult.structuredContent !== null &&
      typeof (contentResult.structuredContent as Record<string, unknown>)
        .data === "object"
    ) {
      parsed = (contentResult.structuredContent as Record<string, unknown>).data;
    } else {
      throw new SourceError(
        "etherscan-mcp",
        "MCP response has no content text",
        false,
      );
    }
    if (typeof parsed !== "object" || parsed === null) {
      throw new SourceError("etherscan-mcp", "MCP content is not an object", false);
    }
    envelope = parsed as Record<string, unknown>;
  }
  return envelope;
}

function extractMcpRows(
  body: Record<string, unknown>,
  onHourlyCap: () => void,
): unknown[] {
  const ok = body.ok;
  const status =
    body.status === undefined || body.status === null
      ? undefined
      : String(body.status);
  const result = body.result;
  const message = detailText(
    typeof result === "string" ? result : undefined,
    body.message,
    body.error,
  );
  if (isHourlyCapText(message)) {
    onHourlyCap();
    throw new SourceError(
      "etherscan-mcp",
      message || "Etherscan MCP hourly cap exceeded",
      false,
      429,
    );
  }
  if (isRateLimitText(message)) {
    throw new SourceError(
      "etherscan-mcp",
      message || "Etherscan MCP rate limit",
      true,
      429,
    );
  }
  if (ok === false || status === "0") {
    if (isMcpNoRecords(body)) return [];
    throw new SourceError(
      "etherscan-mcp",
      message || "Etherscan MCP error",
      false,
    );
  }
  if (Array.isArray(result)) return result;
  if (typeof result === "string") {
    if (isNoRecordsText(result)) return [];
    if (result.trim() === "") {
      if (isMcpNoRecords(body)) return [];
      throw new SourceError(
        "etherscan-mcp",
        message || "Etherscan MCP error",
        false,
      );
    }
    throw new SourceError("etherscan-mcp", result, false);
  }
  if (result === null || result === undefined) {
    if (isMcpNoRecords(body)) return [];
  }
  throw new SourceError(
    "etherscan-mcp",
    message || "unexpected MCP result shape",
    false,
  );
}

// ---------------------------------------------------------------------------
// Routescan envelope handling.
// ---------------------------------------------------------------------------

function extractRoutescanRows(envelope: unknown): unknown[] {
  if (typeof envelope !== "object" || envelope === null) {
    throw new SourceError("routescan", "unexpected Routescan response", false);
  }
  const body = envelope as Record<string, unknown>;
  const status =
    body.status === undefined || body.status === null
      ? undefined
      : String(body.status);
  const result = body.result;
  const message = detailText(
    body.message,
    typeof result === "string" ? result : undefined,
  );

  if (status === "0") {
    if (isRateLimitText(message)) {
      throw new SourceError("routescan", message, true, 429);
    }
    if (typeof result === "string") {
      if (isNoRecordsText(result)) return [];
      if (result.trim() === "") {
        if (isErrorEnvelopeText(message)) {
          throw new SourceError("routescan", message, false);
        }
        return [];
      }
      throw new SourceError("routescan", result || message, false);
    }
    if (Array.isArray(result) && result.length === 0) {
      if (isErrorEnvelopeText(message) && !isNoRecordsText(message)) {
        throw new SourceError("routescan", message, false);
      }
      return [];
    }
    if (isNoRecordsText(message)) return [];
    if (isErrorEnvelopeText(message)) {
      throw new SourceError("routescan", message, false);
    }
    throw new SourceError(
      "routescan",
      message || "Routescan error",
      false,
    );
  }
  if (Array.isArray(result)) return result;
  if (typeof result === "string") {
    if (isNoRecordsText(result)) return [];
    if (isRateLimitText(message)) {
      throw new SourceError("routescan", message, true, 429);
    }
    if (result.trim() === "") {
      if (isErrorEnvelopeText(message)) {
        throw new SourceError("routescan", message, false);
      }
      return [];
    }
    throw new SourceError("routescan", result, false);
  }
  throw new SourceError(
    "routescan",
    message || "unexpected Routescan response",
    false,
  );
}

// ---------------------------------------------------------------------------
// Blockscout pagination cursor.
// ---------------------------------------------------------------------------

function normalizeNextPageParams(
  raw: unknown,
): Record<string, string> | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) return null;
  const entries = Object.entries(raw as Record<string, unknown>).filter(
    ([, value]) => value !== null && value !== undefined,
  );
  if (entries.length === 0) return null;
  const out: Record<string, string> = {};
  for (const [key, value] of entries) {
    out[key] =
      typeof value === "string"
        ? value
        : typeof value === "number" || typeof value === "boolean"
          ? String(value)
          : JSON.stringify(value);
  }
  return out;
}

function buildBlockscoutUrl(
  apiBase: string,
  filter: "to" | "from",
  cursor: Record<string, string> | null,
): string {
  const params = new URLSearchParams();
  params.set("filter", filter);
  params.set("include_zero_value", "false");
  if (cursor === null) {
    params.set("p", "1");
  } else {
    for (const [key, value] of Object.entries(cursor)) params.set(key, value);
  }
  return `${apiBase}?${params.toString()}`;
}

// ---------------------------------------------------------------------------
// RPC `eth_getTransactionByHash` helpers.
// ---------------------------------------------------------------------------

function hexQuantityToBigInt(value: unknown): bigint | null {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]+$/.test(value)) return null;
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}

function hexQuantityToNumber(value: unknown): number | null {
  const b = hexQuantityToBigInt(value);
  if (b === null) return null;
  const n = Number(b);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function parseRpcTxResult(
  result: Record<string, unknown>,
  network: Network,
  wallet: Address,
  hint: TxHint,
  blockTimestamp: number,
): NativeTransferTick | null {
  let txHash: TxHash;
  const txHashRaw = result.hash;
  if (typeof txHashRaw === "string") {
    try {
      txHash = parseTxHash(txHashRaw, network);
    } catch {
      return null;
    }
  } else {
    txHash = hint.txHash;
  }
  const fromRaw = result.from;
  const toRaw = result.to;
  if (typeof fromRaw !== "string" || typeof toRaw !== "string") return null;
  let from: string;
  let to: string;
  try {
    from = parseAddress(fromRaw, network).toLowerCase();
    to = parseAddress(toRaw, network).toLowerCase();
  } catch {
    return null;
  }
  const valueBaseUnits = hexQuantityToBigInt(result.value);
  const blockNumber = hexQuantityToNumber(result.blockNumber);
  if (valueBaseUnits === null || blockNumber === null) return null;
  return {
    network,
    wallet,
    txHash,
    blockNumber,
    blockTimestamp,
    from,
    to,
    valueBaseUnits,
    isError: false,
    source: "rpc",
  };
}

function mapBatchResults(
  items: Record<string, unknown>[],
  expectedCount: number,
): Map<number, Record<string, unknown>> {
  const byId = new Map<number, Record<string, unknown>>();
  for (const item of items) {
    const rawId = item.id;
    let id: number | null = null;
    if (typeof rawId === "number" && Number.isInteger(rawId)) id = rawId;
    else if (typeof rawId === "string" && /^\d+$/.test(rawId)) id = Number(rawId);
    if (id !== null && id >= 0 && id < expectedCount && !byId.has(id)) {
      byId.set(id, item);
    }
  }
  return byId;
}

// ---------------------------------------------------------------------------
// The fetcher class.
// ---------------------------------------------------------------------------

export class NativeHistory {
  private readonly etherscanApiKey: string;
  private readonly fetchFn: FetchLike;
  private readonly v2FetchEnvelope?: (url: string) => Promise<unknown>;
  private readonly mcpCallTool?: (
    name: string,
    args: Record<string, unknown>,
  ) => Promise<unknown>;
  private readonly mcpMinIntervalMs: number;
  private readonly v2MinIntervalMs: number;
  private readonly rpcMinIntervalMs: number;
  private readonly blockscoutMinIntervalMs: number;
  private readonly routescanMinIntervalMs: number;
  private readonly maxPages: number;
  private readonly rpcBatchSize: number;

  /** V2 typed refusals are remembered for the lifetime of this instance. */
  private readonly v2Unsupported = new Set<Network>();
  /** Epoch ms until which the keyless MCP hourly cap is believed active. */
  private mcpBlockedUntil = 0;
  private mcpRequestId = 0;

  constructor(options: NativeHistoryOptions = {}) {
    const key =
      options.etherscanApiKey ?? process.env.ETHERSCAN_API_KEY ?? "";
    this.etherscanApiKey = key.trim();
    this.fetchFn =
      options.fetch ??
      ((input, init) => globalThis.fetch(input, init));
    this.v2FetchEnvelope = options.v2FetchEnvelope;
    this.mcpCallTool = options.mcpCallTool;
    this.mcpMinIntervalMs =
      options.mcpMinIntervalMs ??
      envInterval("ETHERSCAN_MCP_MIN_INTERVAL_MS", DEFAULT_INTERVAL_MS);
    this.v2MinIntervalMs =
      options.v2MinIntervalMs ??
      envInterval("ETHERSCAN_V2_MIN_INTERVAL_MS", DEFAULT_INTERVAL_MS);
    this.rpcMinIntervalMs =
      options.rpcMinIntervalMs ??
      envInterval("NATIVE_RPC_MIN_INTERVAL_MS", DEFAULT_RPC_INTERVAL_MS);
    this.blockscoutMinIntervalMs =
      options.blockscoutMinIntervalMs ??
      envInterval("BLOCKSCOUT_MIN_INTERVAL_MS", DEFAULT_INTERVAL_MS);
    this.routescanMinIntervalMs =
      options.routescanMinIntervalMs ??
      envInterval("ROUTESCAN_MIN_INTERVAL_MS", DEFAULT_INTERVAL_MS);
    const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
    this.maxPages =
      Number.isFinite(maxPages) && maxPages >= 1
        ? Math.floor(maxPages)
        : DEFAULT_MAX_PAGES;
    const envBatch = envBatchSize(
      "NATIVE_RPC_BATCH_SIZE",
      DEFAULT_RPC_BATCH_SIZE,
    );
    const batchSize = options.rpcBatchSize ?? envBatch;
    this.rpcBatchSize =
      Number.isFinite(batchSize) && batchSize >= 1
        ? Math.floor(batchSize)
        : DEFAULT_RPC_BATCH_SIZE;
  }

  private markMcpHourlyBlocked(): void {
    const now = new Date();
    const nextHour = Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
      now.getUTCHours() + 1,
      0,
      5,
    );
    this.mcpBlockedUntil = Math.max(this.mcpBlockedUntil, nextHour);
  }

  // -- Etherscan V2 ---------------------------------------------------------

  private async fetchV2Rows(
    network: Network,
    wallet: Address,
    state: FlatPageState,
  ): Promise<unknown[]> {
    const chainId = ETHERSCAN_CHAIN_IDS[network];
    if (!chainId) {
      throw new SourceError(
        "etherscan-v2",
        `Etherscan V2 does not support ${network}`,
        false,
      );
    }
    if (!this.etherscanApiKey) {
      throw new SourceError("etherscan-v2", "ETHERSCAN_API_KEY is not set", false);
    }
    const params = new URLSearchParams({
      chainid: chainId,
      module: "account",
      action: "txlistinternal",
      address: wallet,
      startblock: "0",
      endblock: state.endblock === null ? "99999999" : String(state.endblock),
      page: String(state.page),
      offset: String(ETHERSCAN_PAGE_SIZE),
      sort: "desc",
      apikey: this.etherscanApiKey,
    });
    const url = `${ETHERSCAN_V2_URL}?${params.toString()}`;
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        let envelope: unknown;
        if (this.v2FetchEnvelope) {
          envelope = await this.v2FetchEnvelope(url);
        } else {
          await waitForSlot(v2Slot, this.v2MinIntervalMs);
          const response = await this.fetchFn(url, {
            headers: { accept: "application/json" },
            signal: AbortSignal.timeout(30_000),
          });
          const status = responseStatus(response);
          const text = await readResponseText(response);
          if (status === 429 || status >= 500) {
            throw new SourceError(
              "etherscan-v2",
              `HTTP ${status} from Etherscan V2`,
              true,
              status,
            );
          }
          if (!responseOk(response, status)) {
            throw new SourceError(
              "etherscan-v2",
              `HTTP ${status} from Etherscan V2: ${text.slice(0, 200)}`,
              false,
              status,
            );
          }
          envelope = parseJsonText(text, "etherscan-v2");
        }
        return extractV2Rows(envelope, () => this.v2Unsupported.add(network));
      } catch (error) {
        if (error instanceof SourceError && !error.retryable) throw error;
        lastError = error;
        if (attempt === MAX_ATTEMPTS) break;
        await sleep(retryBackoff(attempt));
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new SourceError(
          "etherscan-v2",
          String(lastError ?? "Etherscan V2 failed"),
          true,
        );
  }

  private async fetchV2Internal(
    network: Network,
    wallet: Address,
  ): Promise<NativeTransferTick[]> {
    const transfers: NativeTransferTick[] = [];
    let state: FlatPageState = { page: 1, endblock: null };
    let pages = 0;
    for (;;) {
      if (pages >= this.maxPages) {
        throw new SourceError(
          "etherscan-v2",
          `truncated: exceeded maxPages (${this.maxPages})`,
          false,
        );
      }
      const rows = await this.fetchV2Rows(network, wallet, state);
      pages++;
      for (const raw of rows) {
        const tick = parseFlatInternalRow(raw, network, wallet, "etherscan-v2");
        if (tick !== null) transfers.push(tick);
      }
      const next = nextFlatState(rows, state);
      if (next === null) break;
      state = next;
    }
    return transfers;
  }

  // -- Keyless Etherscan MCP -------------------------------------------------

  private async callMcpHttp(
    name: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const response = await this.fetchFn(ETHERSCAN_MCP_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++this.mcpRequestId,
        method: "tools/call",
        params: { name, arguments: args },
      }),
      signal: AbortSignal.timeout(45_000),
    });
    const status = responseStatus(response);
    const text = await readResponseText(response);
    if (!responseOk(response, status)) {
      if (isHourlyCapText(text)) {
        this.markMcpHourlyBlocked();
        throw new SourceError(
          "etherscan-mcp",
          text.slice(0, 300) || `HTTP ${status} from Etherscan MCP`,
          false,
          429,
        );
      }
      if (status === 429 || status >= 500) {
        throw new SourceError(
          "etherscan-mcp",
          `HTTP ${status} from Etherscan MCP`,
          true,
          status,
        );
      }
      throw new SourceError(
        "etherscan-mcp",
        `HTTP ${status} from Etherscan MCP: ${text.slice(0, 200)}`,
        false,
        status,
      );
    }
    try {
      return parseMcpBody(text);
    } catch (error) {
      throw new SourceError(
        "etherscan-mcp",
        errorMessage(error),
        false,
        error instanceof SourceError ? error.status : undefined,
      );
    }
  }

  private async fetchMcpRows(
    network: Network,
    wallet: Address,
    state: FlatPageState,
  ): Promise<unknown[]> {
    if (Date.now() < this.mcpBlockedUntil) {
      throw new SourceError(
        "etherscan-mcp",
        "Etherscan MCP hourly cap active until the next UTC hour",
        false,
        429,
      );
    }
    const chainId = ETHERSCAN_CHAIN_IDS[network];
    if (!chainId) {
      throw new SourceError(
        "etherscan-mcp",
        `Etherscan MCP does not support ${network}`,
        false,
      );
    }
    const args: Record<string, unknown> = {
      address: wallet,
      chainid: chainId,
      startblock: 0,
      endblock: state.endblock === null ? 99999999 : state.endblock,
      page: state.page,
      offset: ETHERSCAN_PAGE_SIZE,
      sort: "desc",
    };
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        let raw: unknown;
        if (this.mcpCallTool) {
          raw = await this.mcpCallTool("get_internal_transactions", args);
        } else {
          await waitForSlot(mcpSlot, this.mcpMinIntervalMs);
          raw = await this.callMcpHttp("get_internal_transactions", args);
        }
        const envelope = extractMcpEnvelope(raw);
        return extractMcpRows(envelope, () => this.markMcpHourlyBlocked());
      } catch (error) {
        const message = errorMessage(error);
        if (isHourlyCapText(message)) {
          this.markMcpHourlyBlocked();
          throw new SourceError("etherscan-mcp", message, false, 429);
        }
        if (error instanceof SourceError && !error.retryable) throw error;
        lastError = error;
        if (attempt === MAX_ATTEMPTS) break;
        await sleep(retryBackoff(attempt));
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new SourceError(
          "etherscan-mcp",
          String(lastError ?? "Etherscan MCP failed"),
          true,
        );
  }

  private async fetchMcpInternal(
    network: Network,
    wallet: Address,
  ): Promise<NativeTransferTick[]> {
    const transfers: NativeTransferTick[] = [];
    let state: FlatPageState = { page: 1, endblock: null };
    let pages = 0;
    for (;;) {
      if (pages >= this.maxPages) {
        throw new SourceError(
          "etherscan-mcp",
          `truncated: exceeded maxPages (${this.maxPages})`,
          false,
        );
      }
      const rows = await this.fetchMcpRows(network, wallet, state);
      pages++;
      for (const raw of rows) {
        const tick = parseFlatInternalRow(raw, network, wallet, "etherscan-mcp");
        if (tick !== null) transfers.push(tick);
      }
      const next = nextFlatState(rows, state);
      if (next === null) break;
      state = next;
    }
    return transfers;
  }

  // -- Blockscout ------------------------------------------------------------

  private async fetchBlockscoutPage(url: string): Promise<Record<string, unknown>> {
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        await waitForSlot(blockscoutSlot, this.blockscoutMinIntervalMs);
        const response = await this.fetchFn(url, {
          headers: { accept: "application/json" },
          signal: AbortSignal.timeout(30_000),
        });
        const status = responseStatus(response);
        const text = await readResponseText(response);
        if (status === 429 || status >= 500) {
          throw new SourceError(
            "blockscout",
            `HTTP ${status}`,
            true,
            status,
          );
        }
        if (!responseOk(response, status)) {
          throw new SourceError(
            "blockscout",
            `HTTP ${status}: ${text.slice(0, 200)}`,
            false,
            status,
          );
        }
        const parsed = parseJsonText(text, "blockscout");
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          throw new SourceError(
            "blockscout",
            "unexpected Blockscout response shape",
            false,
          );
        }
        const body = parsed as Record<string, unknown>;
        if (!Array.isArray(body.items)) {
          throw new SourceError(
            "blockscout",
            "Blockscout response has no items array",
            false,
          );
        }
        return body;
      } catch (error) {
        if (error instanceof SourceError && !error.retryable) throw error;
        lastError = error;
        if (attempt === MAX_ATTEMPTS) break;
        await sleep(retryBackoff(attempt));
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new SourceError(
          "blockscout",
          String(lastError ?? "Blockscout failed"),
          true,
        );
  }

  private async fetchBlockscoutInternal(
    network: Network,
    wallet: Address,
  ): Promise<NativeTransferTick[]> {
    const host = BLOCKSCOUT_HOSTS[network];
    if (!host) {
      throw new SourceError(
        "blockscout",
        `no Blockscout host for ${network}`,
        false,
      );
    }
    const apiBase = `${host}/api/v2/addresses/${wallet}/internal-transactions`;
    const transfers: NativeTransferTick[] = [];
    let pages = 0;
    for (const filter of ["to", "from"] as const) {
      let cursor: Record<string, string> | null = null;
      for (;;) {
        if (pages >= this.maxPages) {
          throw new SourceError(
            "blockscout",
            `truncated: exceeded maxPages (${this.maxPages})`,
            false,
          );
        }
        const url = buildBlockscoutUrl(apiBase, filter, cursor);
        const body = await this.fetchBlockscoutPage(url);
        pages++;
        const items = body.items as unknown[];
        for (const item of items) {
          const tick = parseBlockscoutInternalRow(item, network, wallet);
          if (tick !== null) transfers.push(tick);
        }
        const next = normalizeNextPageParams(body.next_page_params);
        if (next === null) break;
        cursor = next;
      }
    }
    return transfers;
  }

  // -- Routescan -------------------------------------------------------------

  private async fetchRoutescanRows(
    network: Network,
    wallet: Address,
    state: FlatPageState,
  ): Promise<unknown[]> {
    const chainId = ROUTESCAN_CHAIN_IDS[network];
    if (!chainId) {
      throw new SourceError(
        "routescan",
        `Routescan has no chain for ${network}`,
        false,
      );
    }
    const params = new URLSearchParams({
      module: "account",
      action: "txlistinternal",
      address: wallet,
      page: String(state.page),
      offset: String(ETHERSCAN_PAGE_SIZE),
      sort: "desc",
    });
    if (state.endblock !== null) {
      params.set("endblock", String(state.endblock));
    }
    const url = `${ROUTESCAN_BASE}/${chainId}/etherscan/api?${params.toString()}`;
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        await waitForSlot(routescanSlot, this.routescanMinIntervalMs);
        const response = await this.fetchFn(url, {
          headers: { accept: "application/json" },
          signal: AbortSignal.timeout(30_000),
        });
        const status = responseStatus(response);
        const text = await readResponseText(response);
        if (status === 429 || status >= 500) {
          throw new SourceError("routescan", `HTTP ${status}`, true, status);
        }
        if (!responseOk(response, status)) {
          throw new SourceError(
            "routescan",
            `HTTP ${status}: ${text.slice(0, 200)}`,
            false,
            status,
          );
        }
        const envelope = parseJsonText(text, "routescan");
        return extractRoutescanRows(envelope);
      } catch (error) {
        if (error instanceof SourceError && !error.retryable) throw error;
        lastError = error;
        if (attempt === MAX_ATTEMPTS) break;
        await sleep(retryBackoff(attempt));
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new SourceError(
          "routescan",
          String(lastError ?? "Routescan failed"),
          true,
        );
  }

  private async fetchRoutescanInternal(
    network: Network,
    wallet: Address,
  ): Promise<NativeTransferTick[]> {
    const transfers: NativeTransferTick[] = [];
    let state: FlatPageState = { page: 1, endblock: null };
    let pages = 0;
    for (;;) {
      if (pages >= this.maxPages) {
        throw new SourceError(
          "routescan",
          `truncated: exceeded maxPages (${this.maxPages})`,
          false,
        );
      }
      const rows = await this.fetchRoutescanRows(network, wallet, state);
      pages++;
      for (const raw of rows) {
        const tick = parseFlatInternalRow(raw, network, wallet, "routescan");
        if (tick !== null) transfers.push(tick);
      }
      const next = nextFlatState(rows, state);
      if (next === null) break;
      state = next;
    }
    return transfers;
  }

  // -- Public RPC tx.value ---------------------------------------------------

  private async fetchRpcBatch(
    url: string,
    method: string,
    paramsList: unknown[][],
  ): Promise<Record<string, unknown>[]> {
    const body = JSON.stringify(
      paramsList.map((params, index) => ({
        jsonrpc: "2.0",
        id: index,
        method,
        params,
      })),
    );
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        await waitForSlot(rpcSlot, this.rpcMinIntervalMs);
        const response = await this.fetchFn(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
          },
          body,
          signal: AbortSignal.timeout(30_000),
        });
        const status = responseStatus(response);
        const text = await readResponseText(response);
        if (status === 429 || status >= 500) {
          throw new SourceError("rpc", `HTTP ${status}`, true, status);
        }
        if (!responseOk(response, status)) {
          throw new SourceError(
            "rpc",
            `HTTP ${status}: ${text.slice(0, 200)}`,
            false,
            status,
          );
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(text) as unknown;
        } catch {
          throw new SourceError(
            "rpc",
            `invalid JSON: ${text.slice(0, 200)}`,
            true,
          );
        }
        if (!Array.isArray(parsed)) {
          throw new SourceError("rpc", "batch response is not an array", true);
        }
        return parsed.map((item) =>
          typeof item === "object" && item !== null
            ? (item as Record<string, unknown>)
            : {},
        );
      } catch (error) {
        if (error instanceof SourceError && !error.retryable) throw error;
        lastError = error;
        if (attempt === MAX_ATTEMPTS) break;
        await sleep(RPC_RETRY_BASE_MS * attempt);
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new SourceError("rpc", String(lastError ?? "RPC batch failed"), true);
  }

  private async fetchRpcValueTransfers(
    network: Network,
    wallet: Address,
    txHints: TxHint[],
    errors: string[],
  ): Promise<{ transfers: NativeTransferTick[]; answered: boolean }> {
    const url = PUBLIC_RPC_URLS[network];
    if (!url || txHints.length === 0) {
      return { transfers: [], answered: false };
    }
    const timestampByHash = new Map<string, number>();
    for (const hint of txHints) {
      const key = String(hint.txHash).toLowerCase();
      if (!timestampByHash.has(key)) {
        timestampByHash.set(key, hint.blockTimestamp);
      }
    }
    const transfers: NativeTransferTick[] = [];
    let answered = false;
    for (let start = 0; start < txHints.length; start += this.rpcBatchSize) {
      const chunk = txHints.slice(start, start + this.rpcBatchSize);
      const processed = start + chunk.length;
      let responseItems: Record<string, unknown>[];
      try {
        responseItems = await this.fetchRpcBatch(
          url,
          "eth_getTransactionByHash",
          chunk.map((hint) => [hint.txHash]),
        );
      } catch (error) {
        errors.push(providerError("rpc", error));
        continue;
      }
      answered = true;
      const itemsById = mapBatchResults(responseItems, chunk.length);
      let notFound = 0;
      let usable = 0;
      const candidates: NativeTransferTick[] = [];
      for (let index = 0; index < chunk.length; index++) {
        const hint = chunk[index]!;
        const item = itemsById.get(index);
        if (!item) {
          notFound++;
          continue;
        }
        if (item.error !== undefined && item.error !== null) {
          notFound++;
          continue;
        }
        const result = item.result;
        if (typeof result !== "object" || result === null) {
          notFound++;
          continue;
        }
        const timestamp =
          timestampByHash.get(String(hint.txHash).toLowerCase()) ??
          hint.blockTimestamp;
        const tick = parseRpcTxResult(
          result as Record<string, unknown>,
          network,
          wallet,
          hint,
          timestamp,
        );
        if (tick === null) {
          notFound++;
          continue;
        }
        usable++;
        if (tick.valueBaseUnits > 0n) candidates.push(tick);
      }
      if (chunk.length >= RPC_ABORT_MIN_CHUNK && usable === 0) {
        errors.push(`rpc unavailable: aborted after ${processed} txs`);
        break;
      }
      if (notFound > 0) {
        errors.push(`rpc tx not found: ${notFound}`);
      }
      if (candidates.length === 0) continue;
      // Only attach tx.value when the outer transaction actually executed:
      // reverted txs still carry `value` in eth_getTransactionByHash. Batch
      // receipts for the value > 0 subset and accept only status 0x1.
      let receiptItems: Record<string, unknown>[] | null = null;
      try {
        receiptItems = await this.fetchRpcBatch(
          url,
          "eth_getTransactionReceipt",
          candidates.map((tick) => [tick.txHash]),
        );
      } catch (error) {
        errors.push(
          `rpc receipt unavailable: ${candidates.length} (${errorMessage(error)})`,
        );
      }
      if (receiptItems === null) continue;
      const receiptsById = mapBatchResults(receiptItems, candidates.length);
      let reverted = 0;
      let unavailable = 0;
      for (let index = 0; index < candidates.length; index++) {
        const tick = candidates[index]!;
        const item = receiptsById.get(index);
        if (!item || (item.error !== undefined && item.error !== null)) {
          unavailable++;
          continue;
        }
        const result = item.result;
        if (typeof result !== "object" || result === null) {
          unavailable++;
          continue;
        }
        const status = (result as Record<string, unknown>).status;
        if (status === "0x1") {
          transfers.push(tick);
        } else if (status === "0x0") {
          reverted++;
        } else {
          unavailable++;
        }
      }
      if (reverted > 0) errors.push(`rpc reverted tx: ${reverted}`);
      if (unavailable > 0) errors.push(`rpc receipt unavailable: ${unavailable}`);
    }
    return { transfers, answered };
  }

  // -- Public entry point ---------------------------------------------------

  /**
   * Fetch internal native transfers (first successful provider wins) and
   * direct tx.value results via public RPC for `txHints`. Never throws when a
   * provider fails; records errors. If every internal provider fails, returns
   * RPC results plus errors. An error is never reported as an empty success.
   */
  async walletNativeTransfers(
    network: Network,
    wallet: Address,
    txHints: TxHint[],
  ): Promise<NativeHistoryResult> {
    if (network === "solana") {
      return { transfers: [], sources: [], errors: [], internalComplete: true };
    }
    const sources: string[] = [];
    const errors: string[] = [];
    let internal: NativeTransferTick[] | null = null;

    const canUseV2 =
      this.etherscanApiKey !== "" &&
      ETHERSCAN_CHAIN_IDS[network] !== undefined &&
      !this.v2Unsupported.has(network);
    if (canUseV2) {
      try {
        internal = await this.fetchV2Internal(network, wallet);
        sources.push("etherscan-v2");
      } catch (error) {
        errors.push(providerError("etherscan-v2", error));
      }
    }

    if (internal === null) {
      try {
        internal = await this.fetchMcpInternal(network, wallet);
        sources.push("etherscan-mcp");
      } catch (error) {
        errors.push(providerError("etherscan-mcp", error));
      }
    }

    if (internal === null && BLOCKSCOUT_HOSTS[network] !== undefined) {
      try {
        internal = await this.fetchBlockscoutInternal(network, wallet);
        sources.push("blockscout");
      } catch (error) {
        errors.push(providerError("blockscout", error));
      }
    }

    if (internal === null && ROUTESCAN_CHAIN_IDS[network] !== undefined) {
      try {
        internal = await this.fetchRoutescanInternal(network, wallet);
        sources.push("routescan");
      } catch (error) {
        errors.push(providerError("routescan", error));
      }
    }

    const rpc = await this.fetchRpcValueTransfers(
      network,
      wallet,
      txHints,
      errors,
    );
    if (rpc.answered) sources.push("rpc");

    const all: NativeTransferTick[] = [
      ...(internal ?? []),
      ...rpc.transfers,
    ];
    const seen = new Set<string>();
    const transfers: NativeTransferTick[] = [];
    for (const tick of all) {
      const key = [
        tick.txHash,
        tick.from,
        tick.to,
        tick.valueBaseUnits.toString(),
        tick.isError ? "1" : "0",
        tick.source,
      ].join("|");
      if (seen.has(key)) continue;
      seen.add(key);
      transfers.push(tick);
    }
    // Internal rows are executed calls / error-flagged frames as returned by
    // the provider; their parent tx receipt status is not re-checked here.
    return { transfers, sources, errors, internalComplete: internal !== null };
  }
}
