/**
 * Single-transaction EVM receipt fetcher over public JSON-RPC.
 *
 * Used by the receipt analysis command (V0 of the receipt/log-first plan).
 * It returns the raw receipt shape expected by `analyzeReceipt`.
 */
import type { Network } from "../chains";
import { PUBLIC_RPC_URLS } from "../chains";
import type { EvmReceipt, RawReceiptLog } from "../recon/receipt";

const RPC_TIMEOUT_MS = 20_000;

interface RpcLog {
  address?: unknown;
  topics?: unknown;
  data?: unknown;
  logIndex?: unknown;
}

interface RpcReceipt {
  transactionHash?: unknown;
  blockNumber?: unknown;
  status?: unknown;
  from?: unknown;
  logs?: unknown;
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function parseLog(raw: RpcLog): RawReceiptLog | null {
  if (raw === null || typeof raw !== "object") return null;
  const address = stringValue(raw.address);
  const data = stringValue(raw.data);
  if (address === "" || data === "") return null;
  const topics = Array.isArray(raw.topics)
    ? raw.topics.filter((topic): topic is string => typeof topic === "string")
    : [];
  const logIndex =
    typeof raw.logIndex === "string" && raw.logIndex.startsWith("0x")
      ? Number.parseInt(raw.logIndex, 16)
      : undefined;
  return {
    address,
    topics,
    data,
    ...(logIndex !== undefined && Number.isFinite(logIndex) ? { logIndex } : {}),
  };
}

function parseReceipt(value: unknown): EvmReceipt | null {
  if (value === null || typeof value !== "object") return null;
  const raw = value as RpcReceipt;
  const transactionHash = stringValue(raw.transactionHash);
  const blockNumber = stringValue(raw.blockNumber);
  if (transactionHash === "" || blockNumber === "") return null;
  const logs: RawReceiptLog[] = [];
  if (Array.isArray(raw.logs)) {
    for (const entry of raw.logs) {
      if (entry === null || typeof entry !== "object") continue;
      const parsed = parseLog(entry as RpcLog);
      if (parsed !== null) logs.push(parsed);
    }
  }
  const status = stringValue(raw.status);
  const from = stringValue(raw.from);
  return {
    transactionHash,
    blockNumber,
    ...(status !== "" ? { status } : {}),
    ...(from !== "" ? { from } : {}),
    logs,
  };
}

export interface FetchReceiptOptions {
  rpcUrl?: string;
  fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
}

export async function fetchEvmReceipt(
  network: Network,
  txHash: string,
  options: FetchReceiptOptions = {},
): Promise<EvmReceipt> {
  const url = options.rpcUrl ?? PUBLIC_RPC_URLS[network];
  if (url === undefined) {
    throw new Error(`no public RPC URL for network ${network}`);
  }
  const fetcher = options.fetch ?? fetch;
  let response: Response;
  try {
    response = await fetcher(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "eth_getTransactionReceipt",
        params: [txHash],
      }),
      signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`receipt RPC request failed for ${txHash}: ${reason}`);
  }
  if (!response.ok) {
    throw new Error(`receipt RPC HTTP ${response.status} for ${txHash}`);
  }
  const body = (await response.json()) as unknown;
  if (body === null || typeof body !== "object") {
    throw new Error(`receipt RPC returned invalid body for ${txHash}`);
  }
  const envelope = body as { result?: unknown; error?: unknown };
  if (envelope.error !== undefined && envelope.error !== null) {
    const error = envelope.error;
    const message =
      typeof error === "object" && error !== null && "message" in error
        ? String(error.message)
        : JSON.stringify(error);
    throw new Error(`receipt RPC error for ${txHash}: ${message}`);
  }
  const receipt = parseReceipt(envelope.result);
  if (receipt === null) {
    throw new Error(`receipt not found for ${txHash} on ${network}`);
  }
  return receipt;
}
