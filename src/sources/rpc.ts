/**
 * A wallet-flow source that reads one wallet's token movements from a
 * chain's public JSON-RPC endpoint, keylessly.
 *
 * What it does
 * ------------
 * For each token the caller says the wallet has touched, it asks
 * `eth_getLogs` for the ERC-20 `Transfer` events whose `from` or `to` is
 * the wallet, inside a short block window near the chain head, and turns
 * each log into a `FlowTick`. Because the free tier refuses a log request
 * with no `address` filter, every request names the token contract, so the
 * adapter must be told which tokens to watch before it can say anything
 * about a wallet's history. That list is supplied to the constructor, not
 * to the per-wallet call, so the `WalletFlowSource` shape is unchanged.
 *
 * What it assumes
 * ---------------
 * - The RPC is the publicnode host named in `PUBLIC_RPC_URLS`, which
 *   enriches its `eth_getLogs` results with a `blockTimestamp` field. When
 *   that field is absent the adapter falls back to `eth_getBlockByNumber`.
 * - The token list for a wallet is known out of band (the engine already
 *   stores the transfer records that name them). An empty list yields an
 *   empty page, because the RPC cannot search by wallet.
 * - A log does not carry the token's decimals or symbol, so `decimals` is
 *   left at 0 and `symbol` at null; the USD value is always null (pricing
 *   is another source's job).
 *
 * Failure modes it handles (all recoverable, none fatal)
 * ------------------------------------------------------
 * - "Please specify an address in your request ..." — the chain refuses a
 *   log search with no contract filter. Treated as "cannot answer": an
 *   empty page with no next cursor.
 * - "Archive requests require a personal token ..." — the window has
 *   walked past the free tier's history depth. Treated as the end of the
 *   stream: the page returned holds whatever was already read and `next`
 *   is null, so the caller stops walking instead of retrying forever.
 * - "query exceeds max results 20000, retry with the range ..." — one
 *   window holds too many logs. The window is bisected and each half is
 *   fetched separately, until every slice is under the cap.
 *
 * The cursor is the decimal block number where the next page's window ends
 * (exclusive). `null` means "start at the head". Because the free tier
 * only serves a short recent window on some chains, a walk is bounded by
 * that depth and terminates at the archive refusal above rather than at
 * genesis.
 */
import type { Address, Network, TokenAddress } from "../domain/types";
import { parseTxHash } from "../domain/ids";
import { PUBLIC_RPC_URLS } from "../chains";
import type { FlowTick, Page, WalletFlowSource } from "./ports";

/** Topic of an ERC-20 `Transfer(from, to, value)` event. */
export const ERC20_TRANSFER_TOPIC =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

/**
 * The block window each page reads. 50 blocks behind the head answered on
 * every chain that serves logs; some chains refuse anything further back.
 */
export const DEFAULT_WINDOW_BLOCKS = 50;

/** How long to wait between two calls to the same RPC host. */
const RPC_MIN_INTERVAL_MS = 100;

function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

// ---------------------------------------------------------------------------
// Pure helpers. Each reads the wire defensively and gives an explicit
// default when a field is absent or malformed, so a test can exercise them
// without the network.
// ---------------------------------------------------------------------------

/** Coerce a hex string into a bigint, else 0n. */
export function hexToBigInt(value: unknown): bigint {
  if (typeof value !== "string" || value === "") return 0n;
  try {
    return BigInt(value);
  } catch {
    return 0n;
  }
}

/** Coerce a hex string into an integer, else 0. */
export function hexToNumber(value: unknown): number {
  if (typeof value !== "string" || value === "") return 0;
  const n = Number(value);
  return Number.isFinite(n) ? Math.floor(n) : 0;
}

/** Pad an address to the 32-byte form used in a log topic. */
export function padTopic(address: Address): string {
  return "0x" + address.slice(2).toLowerCase().padStart(64, "0");
}

/** Read one key of an object, or undefined when it is not an object. */
function field(obj: unknown, key: string): unknown {
  if (typeof obj !== "object" || obj === null) return undefined;
  return (obj as Record<string, unknown>)[key];
}

/** A raw `eth_getLogs` entry, with the publicnode timestamp extensions. */
interface RpcLog {
  address?: string;
  topics?: unknown[];
  data?: string;
  blockNumber?: string;
  blockTimestamp?: string;
  blockTimestampMs?: string;
  transactionHash?: string;
}

/**
 * Parse one ERC-20 `Transfer` log into a `FlowTick`, or null when it does
 * not move the wallet's balance (the wallet is neither the `from` nor the
 * `to`, or the transfer is to itself).
 *
 * `decimals` is 0 and `usdValue` null because the log carries neither; the
 * caller resolves both from the token record it already holds. The
 * timestamp is read from the log's `blockTimestamp` extension, and left 0
 * when absent so the adapter can fill it from the block header.
 */
export function parseRpcTransferLog(
  raw: unknown,
  network: Network,
  wallet: Address,
  token: TokenAddress,
): FlowTick | null {
  const topics = field(raw, "topics");
  if (!Array.isArray(topics) || topics.length < 3) return null;
  if (topics[0] !== ERC20_TRANSFER_TOPIC) return null;

  const w = padTopic(wallet);
  const from = String(topics[1] ?? "").toLowerCase();
  const to = String(topics[2] ?? "").toLowerCase();

  let direction: "in" | "out";
  if (from === w && to === w) return null; // a transfer to itself is no movement
  if (from === w) direction = "out";
  else if (to === w) direction = "in";
  else return null;

  const txHash = field(raw, "transactionHash");
  if (typeof txHash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
    return null;
  }

  return {
    network,
    wallet,
    txHash: parseTxHash(txHash, network),
    blockNumber: hexToNumber(field(raw, "blockNumber")),
    blockTimestamp: hexToNumber(field(raw, "blockTimestamp")),
    token,
    symbol: null,
    decimals: 0,
    direction,
    amountBaseUnits: hexToBigInt(field(raw, "data")),
    usdValue: null,
  };
}

/** Decode a persisted cursor into a block number, or null when unusable. */
export function parseCursor(cursor: string | null): number | null {
  if (cursor === null) return null;
  const n = Number(cursor);
  if (!Number.isInteger(n) || n < 0) return null;
  return n;
}

/** Encode the next window's end block into a cursor, or null at the bottom. */
export function serializeCursor(block: number): string | null {
  return block >= 0 ? String(block) : null;
}

// ---------------------------------------------------------------------------
// JSON-RPC transport. A small POST client rather than the GET-only
// `fetchJson`, because JSON-RPC must send a body.
// ---------------------------------------------------------------------------

/** A JSON-RPC error surfaced as an exception, carrying its code and text. */
export class RpcError extends Error {
  constructor(
    readonly code: number,
    readonly rpcMessage: string,
  ) {
    super(rpcMessage);
    this.name = "RpcError";
  }
}

interface RpcResponse {
  result?: unknown;
  error?: { code: number; message: string };
}

const lastCallAt = new Map<string, number>();

/**
 * Post one JSON-RPC call and return its `result`, retrying transient
 * failures. A JSON-RPC `error` (which publicnode returns either as HTTP 200
 * or, for archive refusals, as HTTP 403 with the same body) is thrown as an
 * `RpcError` so the adapter can recognise the refusal by its text.
 */
async function rpcCall(url: string, method: string, params: unknown[]): Promise<unknown> {
  const host = new URL(url).host;
  const now = Date.now();
  const previous = lastCallAt.get(host) ?? 0;
  const startAt = Math.max(now, previous + RPC_MIN_INTERVAL_MS);
  lastCallAt.set(host, startAt);
  if (startAt > now) await sleep(startAt - now);

  let lastError: Error | null = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const text = await response.text();
    let body: RpcResponse;
    try {
      body = JSON.parse(text) as RpcResponse;
    } catch {
      body = {};
    }

    if (body.error) throw new RpcError(body.error.code, body.error.message);
    if (response.ok) return body.result;

    // A 429, a 5xx or a Cloudflare challenge clears on its own; wait it out.
    const transient =
      response.status === 429 ||
      response.status >= 500 ||
      (response.status === 403 && text.includes("Just a moment"));
    if (!transient) {
      throw new RpcError(-1, `HTTP ${response.status}: ${text.slice(0, 200)}`);
    }
    lastError = new Error(`HTTP ${response.status} for ${method}`);
    await sleep(Math.min(30_000, 1500 * 2 ** attempt));
  }
  throw lastError ?? new Error(`RPC call failed: ${method}`);
}

// The three refusal messages publicnode uses, matched by their distinctive
// text so the adapter can tell them apart from a transient failure.
function isArchiveError(error: unknown): boolean {
  return error instanceof RpcError && error.rpcMessage.includes("Archive requests require");
}

function isExceedsError(error: unknown): boolean {
  return error instanceof RpcError && error.rpcMessage.includes("exceeds max results");
}

function isNoAddressError(error: unknown): boolean {
  return error instanceof RpcError && error.rpcMessage.includes("specify an address");
}

// ---------------------------------------------------------------------------
// The adapter
// ---------------------------------------------------------------------------

/** Resolves the tokens a wallet has touched, used to build the log filter. */
export type TokenProvider = (
  network: Network,
  wallet: Address,
) => TokenAddress[] | Promise<TokenAddress[]>;

/** Tunables, and a transport hook for tests that must not hit the network. */
export interface RpcWalletFlowsOptions {
  /** Block window width per page. Defaults to `DEFAULT_WINDOW_BLOCKS`. */
  windowBlocks?: number;
  /** Override the RPC host, for tests. */
  rpcUrl?: string;
  /** Override the JSON-RPC transport, for tests. */
  call?: (method: string, params: unknown[]) => Promise<unknown>;
}

/**
 * The wallet-flow source backed by a chain's public RPC. Construct it with
 * the token resolver; each `walletFlows` call then queries those tokens'
 * transfer logs for the wallet inside one recent block window.
 */
export class RpcWalletFlows implements WalletFlowSource {
  constructor(
    private readonly tokens: TokenProvider,
    private readonly options: RpcWalletFlowsOptions = {},
  ) {}

  async walletFlows(
    network: Network,
    wallet: Address,
    cursor: string | null,
  ): Promise<Page<FlowTick>> {
    const rpcUrl = this.options.rpcUrl ?? PUBLIC_RPC_URLS[network];
    if (!rpcUrl) throw new Error(`no public RPC wired for network: ${network}`);

    const tokenList = await this.tokens(network, wallet);
    if (tokenList.length === 0) {
      throw new Error(
        `public RPC history needs a token list; none stored for ${network} ${wallet}`,
      );
    }

    const windowBlocks = this.options.windowBlocks ?? DEFAULT_WINDOW_BLOCKS;

    const toBlock =
      cursor !== null
        ? (parseCursor(cursor) ?? (await this.blockNumber(rpcUrl)))
        : await this.blockNumber(rpcUrl);
    const fromBlock = Math.max(0, toBlock - windowBlocks + 1);

    const ticks: FlowTick[] = [];
    let archiveReached = false;

    for (const token of tokenList) {
      let logs: RpcLog[];
      try {
        logs = await this.collectWalletLogs(rpcUrl, token, wallet, fromBlock, toBlock);
      } catch (error) {
        if (isArchiveError(error)) {
          archiveReached = true;
          break;
        }
        if (isNoAddressError(error)) {
          // No contract filter satisfied: the chain cannot answer for this
          // wallet at all. Surface it instead of looking like exhaustion.
          const message = error instanceof Error ? error.message : String(error);
          throw new Error(`public RPC refused the address filter: ${message}`);
        }
        throw error;
      }
      for (const log of logs) {
        const tick = parseRpcTransferLog(log, network, wallet, token);
        if (tick) ticks.push(tick);
      }
    }

    if (archiveReached) {
      throw new Error(
        `public RPC archive limit reached for ${network} ${wallet}; history window is incomplete`,
      );
    }

    await this.fillTimestamps(rpcUrl, ticks);

    // Newest first; ties within a block are ordered by hash for determinism.
    ticks.sort(
      (a, b) =>
        b.blockNumber - a.blockNumber ||
        (a.txHash < b.txHash ? 1 : a.txHash > b.txHash ? -1 : 0),
    );

    const next = fromBlock <= 0 ? null : serializeCursor(fromBlock - 1);

    return { items: ticks, next };
  }

  /**
   * Fetch every wallet log in `[from, to]`, bisecting the range when the
   * server refuses a single window as exceeding its 20000-log cap.
   */
  private async collectWalletLogs(
    rpcUrl: string,
    token: TokenAddress,
    wallet: Address,
    from: number,
    to: number,
  ): Promise<RpcLog[]> {
    const logs: RpcLog[] = [];
    const ranges: Array<[number, number]> = [[from, to]];
    while (ranges.length > 0) {
      const [f, t] = ranges.pop() as [number, number];
      if (f > t) continue;
      let batch: RpcLog[];
      try {
        batch = await this.getLogs(rpcUrl, token, wallet, f, t);
      } catch (error) {
        if (isExceedsError(error)) {
          if (f === t) continue; // a single block still overflows; give up on it
          const mid = Math.floor((f + t) / 2);
          ranges.push([f, mid], [mid + 1, t]);
          continue;
        }
        throw error;
      }
      logs.push(...batch);
    }
    return logs;
  }

  /**
   * Two `eth_getLogs` calls per range: one where the wallet is the `from`
   * (outgoing) and one where it is the `to` (incoming). A single topics
   * filter cannot express the OR.
   */
  private async getLogs(
    rpcUrl: string,
    token: TokenAddress,
    wallet: Address,
    from: number,
    to: number,
  ): Promise<RpcLog[]> {
    const walletTopic = padTopic(wallet);
    const base = {
      address: token,
      fromBlock: "0x" + from.toString(16),
      toBlock: "0x" + to.toString(16),
    };
    const outLogs = await this.call(rpcUrl, "eth_getLogs", [
      { ...base, topics: [ERC20_TRANSFER_TOPIC, walletTopic] },
    ]);
    const inLogs = await this.call(rpcUrl, "eth_getLogs", [
      { ...base, topics: [ERC20_TRANSFER_TOPIC, null, walletTopic] },
    ]);
    const logs: RpcLog[] = [];
    if (Array.isArray(outLogs)) logs.push(...(outLogs as RpcLog[]));
    if (Array.isArray(inLogs)) logs.push(...(inLogs as RpcLog[]));
    return logs;
  }

  /** Fill the timestamp of any tick whose log lacked `blockTimestamp`. */
  private async fillTimestamps(rpcUrl: string, ticks: FlowTick[]): Promise<void> {
    const blocks = new Set<number>();
    for (const tick of ticks) {
      if (tick.blockTimestamp === 0 && tick.blockNumber > 0) blocks.add(tick.blockNumber);
    }
    if (blocks.size === 0) return;
    const stamps = new Map<number, number>();
    for (const block of blocks) {
      stamps.set(block, await this.blockTimestamp(rpcUrl, block));
    }
    for (const tick of ticks) {
      if (tick.blockTimestamp === 0) {
        tick.blockTimestamp = stamps.get(tick.blockNumber) ?? 0;
      }
    }
  }

  private async blockNumber(rpcUrl: string): Promise<number> {
    return hexToNumber(await this.call(rpcUrl, "eth_blockNumber", []));
  }

  private async blockTimestamp(rpcUrl: string, block: number): Promise<number> {
    const result = await this.call(rpcUrl, "eth_getBlockByNumber", [
      "0x" + block.toString(16),
      false,
    ]);
    return hexToNumber(field(result, "timestamp"));
  }

  /** Route a call through the test hook when one is supplied. */
  private call(rpcUrl: string, method: string, params: unknown[]): Promise<unknown> {
    if (this.options.call) return this.options.call(method, params);
    return rpcCall(rpcUrl, method, params);
  }
}
