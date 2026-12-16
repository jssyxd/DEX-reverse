/**
 * Keyless Routescan fallback for the chains it serves (eth, avax).
 *
 * Routescan's Etherscan-compatible API answers on chain ids 1 and 43114 with
 * the same flat field shape as Etherscan, so parsing and cursor planning are
 * shared with the keyless Etherscan MCP adapter.
 */
import type { Address, Network } from "../domain/types";
import type { FlowTick, Page, TxTick, WalletFlowSource, WalletTxSource } from "./ports";
import { SourceError } from "./ports";
import {
  ETHERSCAN_PAGE_SIZE,
  decodeEtherscanCursor,
  encodeEtherscanCursor,
  parseEtherscanTransaction,
  parseEtherscanTransfer,
} from "./etherscan-mcp";
import { fetchJson } from "../net/http";

const ROUTESCAN_BASE = "https://api.routescan.io/v2/network/mainnet/evm";
export const ROUTESCAN_PROVIDER = "routescan";

export const ROUTESCAN_CHAIN_IDS: Partial<Record<Network, string>> = {
  eth: "1",
  avax: "43114",
};

interface RoutescanEnvelope {
  status?: string;
  message?: string;
  result?: unknown;
}

export interface RoutescanOptions {
  /** Transport override for tests. */
  fetch?: (url: string) => Promise<RoutescanEnvelope>;
}

export class Routescan implements WalletFlowSource, WalletTxSource {
  private readonly get: (url: string) => Promise<RoutescanEnvelope>;

  constructor(options: RoutescanOptions = {}) {
    this.get =
      options.fetch ??
      ((url) =>
        fetchJson<RoutescanEnvelope>(url, {
          minIntervalMs: 550,
        }));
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
      next: nextCursor(rows, state, "flows"),
      provider: ROUTESCAN_PROVIDER,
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
      next: nextCursor(rows, state, "txs"),
      provider: ROUTESCAN_PROVIDER,
    };
  }

  private async fetchRows(
    network: Network,
    wallet: Address,
    action: "tokentx" | "txlist",
    state: { page: number; endblock: number | null },
  ): Promise<unknown[]> {
    const chainId = ROUTESCAN_CHAIN_IDS[network];
    if (!chainId) {
      throw new SourceError(
        ROUTESCAN_PROVIDER,
        `Routescan has no keyless chain for ${network}`,
        false,
      );
    }
    const params = new URLSearchParams({
      module: "account",
      action,
      address: wallet,
      page: String(state.page),
      offset: String(ETHERSCAN_PAGE_SIZE),
      sort: "desc",
    });
    if (state.endblock !== null) params.set("endblock", String(state.endblock));
    const url = `${ROUTESCAN_BASE}/${chainId}/etherscan/api?${params.toString()}`;
    const body = await this.get(url);
    if (body.status === "0") {
      const message = body.message ?? "";
      if (typeof body.result === "string") {
        if (/no .* found/i.test(body.result) || body.result.trim() === "") return [];
        throw new SourceError(ROUTESCAN_PROVIDER, body.result, false);
      }
      if (/no .* found/i.test(message)) return [];
      throw new SourceError(
        ROUTESCAN_PROVIDER,
        `${message}: ${typeof body.result === "string" ? body.result : JSON.stringify(body.result)}`,
        false,
      );
    }
    if (Array.isArray(body.result)) return body.result;
    if (typeof body.result === "string") {
      if (/no .* found/i.test(body.result) || body.result.trim() === "") return [];
      throw new SourceError(ROUTESCAN_PROVIDER, body.result, false);
    }
    throw new SourceError(ROUTESCAN_PROVIDER, "unexpected Routescan response", true);
  }
}

function nextCursor(
  rows: unknown[],
  state: { page: number; endblock: number | null },
  stream: "flows" | "txs",
): string | null {
  if (rows.length < ETHERSCAN_PAGE_SIZE) return null;
  if (state.page < 10) {
    return encodeEtherscanCursor({
      v: 1,
      stream,
      page: state.page + 1,
      endblock: state.endblock,
    });
  }
  let minBlock: number | null = null;
  for (const row of rows) {
    if (typeof row !== "object" || row === null) continue;
    const value = (row as Record<string, unknown>).blockNumber;
    const block = typeof value === "string" ? Number(value) : null;
    if (block !== null && Number.isFinite(block) && (minBlock === null || block < minBlock)) {
      minBlock = block;
    }
  }
  if (minBlock === null || minBlock <= 0) return null;
  return encodeEtherscanCursor({
    v: 1,
    stream,
    page: 1,
    endblock: minBlock - 1,
  });
}
