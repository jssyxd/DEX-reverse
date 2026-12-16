/**
 * Etherscan API V2 adapter for EVM wallet history.
 *
 * One API key covers every supported EVM chain through the `chainid`
 * parameter. The adapter reuses the flat Etherscan wire parser and cursor
 * shape of the MCP source, and pages within the free tier's 10k-row window
 * (offset 1000, 10 pages) before keyset-slicing to an earlier end block.
 */
import type { Address, Network } from "../domain/types";
import type { FlowTick, Page, TxTick, WalletFlowSource, WalletTxSource } from "./ports";
import { SourceError } from "./ports";
import {
  ETHERSCAN_CHAIN_IDS,
  ETHERSCAN_MAX_PAGES_PER_WINDOW,
  ETHERSCAN_PAGE_SIZE,
  ETHERSCAN_PROVIDER,
  decodeEtherscanCursor,
  encodeEtherscanCursor,
  type EtherscanCursor,
  parseEtherscanTransaction,
  parseEtherscanTransfer,
} from "./etherscan-mcp";

const DEFAULT_URL = "https://api.etherscan.io/v2/api";
const DEFAULT_MIN_INTERVAL_MS = 200;
const MAX_ATTEMPTS = 5;

type Stream = "flows" | "txs";

export interface EtherscanV2Options {
  /** API key; defaults to `ETHERSCAN_API_KEY`. */
  apiKey?: string;
  /** Override the API base URL, for tests. */
  url?: string;
  /** Global spacing between calls; defaults to 200ms (5 req/s free tier). */
  minIntervalMs?: number;
  /** Override the JSON transport, for tests. */
  fetchEnvelope?: (url: string) => Promise<unknown>;
}

interface V2Envelope {
  status?: string;
  message?: string;
  result?: unknown;
}

let nextSlotAt = 0;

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

async function defaultFetchEnvelope(
  url: string,
  minIntervalMs: number,
): Promise<unknown> {
  let lastError: Error | null = null;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    await waitForSlot(minIntervalMs);
    try {
      const response = await fetch(url, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(30_000),
      });
      const text = await response.text();
      if (response.status === 429 || response.status >= 500) {
        await sleep(Math.min(5_000, 500 * 2 ** attempt));
        lastError = new SourceError(
          ETHERSCAN_PROVIDER,
          `HTTP ${response.status} from Etherscan V2`,
          true,
          response.status,
        );
        continue;
      }
      if (!response.ok) {
        throw new SourceError(
          ETHERSCAN_PROVIDER,
          `HTTP ${response.status} from Etherscan V2: ${text.slice(0, 200)}`,
          false,
          response.status,
        );
      }
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new SourceError(
          ETHERSCAN_PROVIDER,
          `invalid JSON from Etherscan V2: ${text.slice(0, 200)}`,
          true,
        );
      }
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      if (error instanceof SourceError && !error.retryable) throw error;
      if (attempt === MAX_ATTEMPTS - 1) break;
      await sleep(Math.min(5_000, 500 * 2 ** attempt));
    }
  }
  throw lastError ?? new SourceError(ETHERSCAN_PROVIDER, "Etherscan V2 failed", true);
}

function extractRows(envelope: unknown): unknown[] {
  if (typeof envelope !== "object" || envelope === null) {
    throw new SourceError(ETHERSCAN_PROVIDER, "Etherscan V2 returned a non-object", true);
  }
  const body = envelope as V2Envelope;
  if (body.status === "1" && Array.isArray(body.result)) return body.result;
  const message = String(body.result ?? body.message ?? "Etherscan V2 error");
  if (body.status === "0") {
    if (/no transactions found/i.test(message) || /no records found/i.test(message)) {
      return [];
    }
    if (Array.isArray(body.result) && body.result.length === 0) return [];
    if (/rate limit|max calls|too many/i.test(message)) {
      throw new SourceError(ETHERSCAN_PROVIDER, message, true, 429);
    }
    throw new SourceError(ETHERSCAN_PROVIDER, message, false);
  }
  if (Array.isArray(body.result)) return body.result;
  throw new SourceError(ETHERSCAN_PROVIDER, message, false);
}

export class EtherscanV2 implements WalletFlowSource, WalletTxSource {
  private readonly apiKey: string;
  private readonly url: string;
  private readonly minIntervalMs: number;
  private readonly fetchEnvelope: (url: string) => Promise<unknown>;

  constructor(options: EtherscanV2Options = {}) {
    this.apiKey = (options.apiKey ?? process.env.ETHERSCAN_API_KEY ?? "").trim();
    this.url = options.url ?? DEFAULT_URL;
    const envInterval = Number(process.env.ETHERSCAN_V2_MIN_INTERVAL_MS);
    this.minIntervalMs =
      options.minIntervalMs ??
      (Number.isFinite(envInterval) && envInterval >= 0
        ? envInterval
        : DEFAULT_MIN_INTERVAL_MS);
    this.fetchEnvelope =
      options.fetchEnvelope ?? ((url) => defaultFetchEnvelope(url, this.minIntervalMs));
  }

  private buildUrl(
    network: Network,
    wallet: Address,
    action: "tokentx" | "txlist",
    state: EtherscanCursor,
  ): string {
    const chainId = ETHERSCAN_CHAIN_IDS[network];
    if (!chainId) {
      throw new SourceError(
        ETHERSCAN_PROVIDER,
        `Etherscan V2 does not support ${network}`,
        false,
      );
    }
    if (!this.apiKey) {
      throw new SourceError(ETHERSCAN_PROVIDER, "ETHERSCAN_API_KEY is not set", false);
    }
    const params = new URLSearchParams({
      chainid: chainId,
      module: "account",
      action,
      address: wallet,
      startblock: "0",
      endblock: state.endblock === null ? "99999999" : String(state.endblock),
      page: String(state.page),
      offset: String(ETHERSCAN_PAGE_SIZE),
      sort: "desc",
      apikey: this.apiKey,
    });
    return `${this.url}?${params.toString()}`;
  }

  private nextCursor(rows: unknown[], state: EtherscanCursor): string | null {
    if (rows.length < ETHERSCAN_PAGE_SIZE) return null;
    if (state.page < ETHERSCAN_MAX_PAGES_PER_WINDOW) {
      return encodeEtherscanCursor({ ...state, page: state.page + 1 });
    }
    let minBlock: number | null = null;
    for (const row of rows) {
      if (typeof row !== "object" || row === null) continue;
      const raw = (row as Record<string, unknown>).blockNumber;
      const block = typeof raw === "number" ? raw : Number(String(raw));
      if (Number.isSafeInteger(block) && (minBlock === null || block < minBlock)) {
        minBlock = block;
      }
    }
    if (minBlock === null || minBlock <= 0) return null;
    return encodeEtherscanCursor({
      v: 1,
      stream: state.stream,
      page: 1,
      endblock: minBlock - 1,
    });
  }

  private async fetchRows(
    network: Network,
    wallet: Address,
    action: "tokentx" | "txlist",
    state: EtherscanCursor,
  ): Promise<unknown[]> {
    const url = this.buildUrl(network, wallet, action, state);
    return extractRows(await this.fetchEnvelope(url));
  }

  async walletFlows(
    network: Network,
    wallet: Address,
    cursor: string | null,
  ): Promise<Page<FlowTick>> {
    const state = decodeEtherscanCursor(cursor, "flows");
    const rows = await this.fetchRows(network, wallet, "tokentx", state);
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
    const rows = await this.fetchRows(network, wallet, "txlist", state);
    const items = rows
      .map((row) => parseEtherscanTransaction(row, network, wallet))
      .filter((tick): tick is TxTick => tick !== null);
    return {
      items,
      next: this.nextCursor(rows, state),
      provider: ETHERSCAN_PROVIDER,
    };
  }
}
