/**
 * Keyless Etherscan MCP adapter for EVM wallet history.
 *
 * The hosted MCP endpoint (`https://mcp-keyless.etherscan.io/mcp`) exposes
 * Etherscan V2 account queries for every target EVM chain without an API
 * key. It returns the flat Etherscan field shape, so this module owns the
 * mapping to FlowTick/TxTick and the page/keyset cursor.
 *
 * Wire facts verified live on 2026-12-16:
 * - tools: get_token_transfers, get_transactions, get_block_by_timestamp, ...
 * - `page * offset <= 10000`; offset 1000 gives 10 pages per block window.
 * - shared cap `Max calls per sec rate limit reached (20/sec)`.
 * - responses are JSON or SSE (`data: {...}`) with `result.content[0].text`
 *   carrying a JSON string `{ok,status,message,result}`.
 */
import { parseTokenAddress, parseTxHash } from "../domain/ids";
import type { Address, Network } from "../domain/types";
import type { FlowTick, Page, TxTick, WalletFlowSource, WalletTxSource } from "./ports";
import { SourceError } from "./ports";

export const ETHERSCAN_MCP_URL = "https://mcp-keyless.etherscan.io/mcp";
export const ETHERSCAN_PROVIDER = "etherscan";
export const ETHERSCAN_PAGE_SIZE = 1000;
export const ETHERSCAN_MAX_PAGES_PER_WINDOW = 10;
const MAX_ATTEMPTS = 6;
const MIN_INTERVAL_ENV = "ETHERSCAN_MCP_MIN_INTERVAL_MS";

export const ETHERSCAN_CHAIN_IDS: Partial<Record<Network, string>> = {
  eth: "1",
  bsc: "56",
  base: "8453",
  arbitrum: "42161",
  polygon_pos: "137",
  optimism: "10",
  avax: "43114",
  zksync: "324",
  scroll: "534352",
  linea: "59144",
  celo: "42220",
};

type Stream = "flows" | "txs";

interface EtherscanEnvelope {
  ok?: boolean;
  status?: string;
  message?: string;
  error?: string;
  result?: unknown;
}

export interface EtherscanCursor {
  v: 1;
  stream: Stream;
  page: number;
  endblock: number | null;
}

export interface EtherscanMcpOptions {
  /** Override the MCP endpoint, for a test. */
  url?: string;
  /** Global spacing between calls, default 200ms (5 req/s, under the 20/s cap). */
  minIntervalMs?: number;
  /** Transport override returning the parsed Etherscan envelope. */
  callTool?: (name: string, args: Record<string, unknown>) => Promise<EtherscanEnvelope>;
}

/** Process-wide slot clock so parallel wallets share one rate limit. */
let nextSlotAt = 0;
/** When the shared Etherscan proxy's hourly cap trips, stop hammering it. */
let hourlyBlockedUntil = 0;

function markHourlyBlocked(): void {
  const now = new Date();
  const nextHour = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
    now.getUTCHours() + 1,
    0,
    5,
  );
  hourlyBlockedUntil = Math.max(hourlyBlockedUntil, nextHour);
}

function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

async function waitForSlot(minIntervalMs: number): Promise<void> {
  const now = Date.now();
  const start = Math.max(now, nextSlotAt);
  nextSlotAt = start + minIntervalMs;
  if (start > now) await sleep(start - now);
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function asInt(value: unknown): number | null {
  const raw = typeof value === "number" ? String(value) : asString(value);
  if (raw === null || !/^-?\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

function asBigInt(value: unknown): bigint | null {
  const raw = typeof value === "number" ? String(value) : asString(value);
  if (raw === null || !/^\d+$/.test(raw)) return null;
  try {
    return BigInt(raw);
  } catch {
    return null;
  }
}

function isValidResponse(response: unknown): boolean {
  return typeof response === "object" && response !== null;
}

/** Decode one SSE or JSON body into the JSON-RPC response object. */
export function parseMcpBody(text: string): Record<string, unknown> {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    // SSE: one or more `data: {...}` lines.
    for (const line of trimmed.split(/\r?\n/)) {
      const match = /^data:\s*(.*)$/.exec(line.trim());
      if (!match || match[1] === "[DONE]") continue;
      try {
        return JSON.parse(match[1]!) as Record<string, unknown>;
      } catch {
        // keep scanning
      }
    }
  }
  throw new SourceError(
    ETHERSCAN_PROVIDER,
    `invalid MCP response: ${text.slice(0, 200)}`,
    true,
  );
}

function envelopeFromRpcResponse(response: Record<string, unknown>): EtherscanEnvelope {
  const rpcError = response.error as { message?: unknown } | undefined;
  if (rpcError) {
    const message = typeof rpcError.message === "string" ? rpcError.message : "MCP error";
    throw new SourceError(ETHERSCAN_PROVIDER, message, /rate|overload|timeout/i.test(message));
  }
  const result = response.result as
    | { isError?: boolean; content?: Array<{ type?: string; text?: string }> }
    | undefined;
  const text = result?.content?.[0]?.text;
  if (typeof text !== "string") {
    if (result?.isError) {
      throw new SourceError(ETHERSCAN_PROVIDER, "MCP tool returned an error", true);
    }
    throw new SourceError(ETHERSCAN_PROVIDER, "MCP response has no content text", true);
  }
  let envelope: unknown;
  try {
    envelope = JSON.parse(text);
  } catch {
    throw new SourceError(
      ETHERSCAN_PROVIDER,
      `MCP content is not JSON: ${text.slice(0, 200)}`,
      true,
    );
  }
  if (!isValidResponse(envelope)) {
    throw new SourceError(ETHERSCAN_PROVIDER, "MCP content is not an object", true);
  }
  const parsed = envelope as EtherscanEnvelope;
  if (parsed.ok === false || (parsed.status === "0" && !isNoRecords(parsed))) {
    const message = String(
      parsed.error ?? parsed.message ?? parsed.result ?? "Etherscan MCP error",
    );
    if (/hourly|proxy rate limit exceeded/i.test(message)) {
      markHourlyBlocked();
      throw new SourceError(ETHERSCAN_PROVIDER, message, false, 429);
    }
    const rateLimited = /rate limit|max calls|too many|overloaded/i.test(message);
    const windowTooLarge = /result window is too large|page.*offset/i.test(message);
    throw new SourceError(
      ETHERSCAN_PROVIDER,
      message,
      rateLimited,
      windowTooLarge ? 400 : undefined,
    );
  }
  return parsed;
}

function isNoRecords(envelope: EtherscanEnvelope): boolean {
  if (typeof envelope.result === "string") {
    return /no .* found/i.test(envelope.result) || envelope.result.trim() === "";
  }
  if (Array.isArray(envelope.result)) return envelope.result.length === 0;
  return envelope.result === null || envelope.result === undefined;
}

function extractRows(envelope: EtherscanEnvelope): unknown[] {
  if (Array.isArray(envelope.result)) return envelope.result;
  if (isNoRecords(envelope)) return [];
  throw new SourceError(
    ETHERSCAN_PROVIDER,
    typeof envelope.result === "string"
      ? envelope.result
      : "Etherscan MCP returned an unexpected result shape",
    false,
  );
}

/** Parse one Etherscan-flat token transfer into a FlowTick, or null when malformed. */
export function parseEtherscanTransfer(
  raw: unknown,
  network: Network,
  wallet: Address,
): FlowTick | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const from = asString(record.from)?.toLowerCase();
  const to = asString(record.to)?.toLowerCase();
  const w = wallet.toLowerCase();
  let direction: "in" | "out";
  if (from === w) direction = "out";
  else if (to === w) direction = "in";
  else return null;

  const hashRaw = asString(record.hash);
  const contractRaw = asString(record.contractAddress);
  if (!hashRaw || !contractRaw) return null;
  let txHash;
  let token;
  try {
    txHash = parseTxHash(hashRaw, network);
    token = parseTokenAddress(contractRaw, network);
  } catch {
    return null;
  }
  if (!token) return null;
  const amount = asBigInt(record.value);
  const blockNumber = asInt(record.blockNumber);
  const blockTimestamp = asInt(record.timeStamp);
  if (amount === null || blockNumber === null || blockTimestamp === null) return null;
  const decimals = asInt(record.tokenDecimal);
  return {
    network,
    wallet,
    txHash,
    blockNumber,
    blockTimestamp,
    token,
    symbol: asString(record.tokenSymbol),
    decimals: decimals === null ? 0 : Math.max(0, decimals),
    direction,
    amountBaseUnits: amount,
    usdValue: null,
  };
}

/** Parse one Etherscan-flat transaction into a TxTick, or null when malformed. */
export function parseEtherscanTransaction(
  raw: unknown,
  network: Network,
  wallet: Address,
): TxTick | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const hashRaw = asString(record.hash);
  if (!hashRaw) return null;
  let txHash;
  try {
    txHash = parseTxHash(hashRaw, network);
  } catch {
    return null;
  }
  const blockNumber = asInt(record.blockNumber);
  const blockTimestamp = asInt(record.timeStamp);
  if (blockNumber === null || blockTimestamp === null) return null;
  const gasUsed = asBigInt(record.gasUsed);
  const gasLimit = asBigInt(record.gas);
  const gasPrice = asBigInt(record.gasPrice);
  const nonce = asInt(record.nonce);
  const feeNative =
    gasUsed !== null && gasPrice !== null ? gasUsed * gasPrice : null;
  const functionName = asString(record.functionName);
  const methodId = asString(record.methodId);
  return {
    network,
    wallet,
    txHash,
    blockNumber,
    blockTimestamp,
    method: functionName ?? methodId,
    nonce,
    gasUsed,
    gasLimit,
    gasPrice,
    feeUsd: null,
    feeNative,
  };
}

/** Parse a stored cursor; incompatible/legacy cursors restart at page 1. */
export function decodeEtherscanCursor(
  raw: string | null,
  stream: Stream,
): EtherscanCursor {
  if (!raw) return { v: 1, stream, page: 1, endblock: null };
  try {
    const parsed = JSON.parse(raw) as Partial<EtherscanCursor>;
    if (
      parsed.v === 1 &&
      parsed.stream === stream &&
      typeof parsed.page === "number" &&
      Number.isInteger(parsed.page) &&
      parsed.page >= 1 &&
      (parsed.endblock === null ||
        (typeof parsed.endblock === "number" && Number.isInteger(parsed.endblock)))
    ) {
      return {
        v: 1,
        stream,
        page: parsed.page,
        endblock: parsed.endblock ?? null,
      };
    }
  } catch {
    // fall through to fresh cursor
  }
  return { v: 1, stream, page: 1, endblock: null };
}

export function encodeEtherscanCursor(cursor: EtherscanCursor): string {
  return JSON.stringify(cursor);
}

/** The default HTTP MCP transport with global pacing and backoff. */
function createHttpCall(options: EtherscanMcpOptions) {
  const url = options.url ?? ETHERSCAN_MCP_URL;
  const envInterval = Number(process.env[MIN_INTERVAL_ENV]);
  const minIntervalMs =
    options.minIntervalMs ??
    (Number.isFinite(envInterval) && envInterval >= 0 ? envInterval : 200);
  let requestId = 0;

  return async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<EtherscanEnvelope> => {
    let lastError: Error | null = null;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      if (Date.now() < hourlyBlockedUntil) {
        throw new SourceError(
          ETHERSCAN_PROVIDER,
          "Etherscan keyless proxy hourly rate limit is active; retry after the hour resets",
          false,
          429,
        );
      }
      await waitForSlot(minIntervalMs);
      try {
        const response = await fetch(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: ++requestId,
            method: "tools/call",
            params: { name, arguments: args },
          }),
          signal: AbortSignal.timeout(45_000),
        });
        const text = await response.text();
        if (response.status === 429 || response.status >= 500) {
          const retryAfter = Number(response.headers.get("retry-after"));
          await sleep(
            Number.isFinite(retryAfter) && retryAfter > 0
              ? retryAfter * 1000
              : Math.min(5_000, 400 * 2 ** attempt),
          );
          lastError = new SourceError(
            ETHERSCAN_PROVIDER,
            `HTTP ${response.status} from Etherscan MCP`,
            true,
            response.status,
          );
          continue;
        }
        if (!response.ok) {
          throw new SourceError(
            ETHERSCAN_PROVIDER,
            `HTTP ${response.status} from Etherscan MCP: ${text.slice(0, 200)}`,
            false,
            response.status,
          );
        }
        try {
          return envelopeFromRpcResponse(parseMcpBody(text));
        } catch (error) {
          if (error instanceof SourceError && error.retryable) {
            lastError = error;
            await sleep(Math.min(5_000, 400 * 2 ** attempt));
            continue;
          }
          throw error;
        }
      } catch (error) {
        if (error instanceof SourceError && !error.retryable) throw error;
        lastError = error instanceof Error ? error : new Error(String(error));
        if (attempt === MAX_ATTEMPTS - 1) break;
        await sleep(Math.min(5_000, 400 * 2 ** attempt));
      }
    }
    throw lastError ?? new SourceError(ETHERSCAN_PROVIDER, "Etherscan MCP failed", true);
  };
}

export class EtherscanMcp implements WalletFlowSource, WalletTxSource {
  private readonly call: (
    name: string,
    args: Record<string, unknown>,
  ) => Promise<EtherscanEnvelope>;

  constructor(options: EtherscanMcpOptions = {}) {
    this.call = options.callTool ?? createHttpCall(options);
  }

  async walletFlows(
    network: Network,
    wallet: Address,
    cursor: string | null,
  ): Promise<Page<FlowTick>> {
    const state = decodeEtherscanCursor(cursor, "flows");
    const rows = await this.fetchRows(network, wallet, "get_token_transfers", state);
    const items = rows
      .map((row) => parseEtherscanTransfer(row, network, wallet))
      .filter((tick): tick is FlowTick => tick !== null);
    return {
      items,
      next: this.nextCursor(rows, state),
      provider: ETHERSCAN_PROVIDER,
    };
  }

  async walletTransactions(
    network: Network,
    wallet: Address,
    cursor: string | null,
  ): Promise<Page<TxTick>> {
    const state = decodeEtherscanCursor(cursor, "txs");
    const rows = await this.fetchRows(network, wallet, "get_transactions", state);
    const items = rows
      .map((row) => parseEtherscanTransaction(row, network, wallet))
      .filter((tick): tick is TxTick => tick !== null);
    return {
      items,
      next: this.nextCursor(rows, state),
      provider: ETHERSCAN_PROVIDER,
    };
  }

  private async fetchRows(
    network: Network,
    wallet: Address,
    tool: "get_token_transfers" | "get_transactions",
    state: EtherscanCursor,
  ): Promise<unknown[]> {
    const chainId = ETHERSCAN_CHAIN_IDS[network];
    if (!chainId) {
      throw new SourceError(
        ETHERSCAN_PROVIDER,
        `Etherscan MCP does not support ${network}`,
        false,
      );
    }
    const args: Record<string, unknown> = {
      address: wallet,
      chainid: chainId,
      page: state.page,
      offset: ETHERSCAN_PAGE_SIZE,
      sort: "desc",
    };
    if (state.endblock !== null) args.endblock = state.endblock;
    const envelope = await this.call(tool, args);
    if (envelope.ok === false || (envelope.status === "0" && !isNoRecords(envelope))) {
      const message = String(
        envelope.error ?? envelope.message ?? envelope.result ?? "Etherscan MCP error",
      );
      throw new SourceError(
        ETHERSCAN_PROVIDER,
        message,
        /rate limit|max calls/i.test(message),
      );
    }
    return extractRows(envelope);
  }

  private nextCursor(rows: unknown[], state: EtherscanCursor): string | null {
    if (rows.length < ETHERSCAN_PAGE_SIZE) return null;
    if (state.page < ETHERSCAN_MAX_PAGES_PER_WINDOW) {
      return encodeEtherscanCursor({ ...state, page: state.page + 1 });
    }
    let minBlock: number | null = null;
    for (const row of rows) {
      if (typeof row !== "object" || row === null) continue;
      const block = asInt((row as Record<string, unknown>).blockNumber);
      if (block !== null && (minBlock === null || block < minBlock)) minBlock = block;
    }
    if (minBlock === null || minBlock <= 0) return null;
    return encodeEtherscanCursor({
      v: 1,
      stream: state.stream,
      page: 1,
      endblock: minBlock - 1,
    });
  }
}
