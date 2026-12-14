/**
 * The Blockscout wallet-history adapter, keyless and chain-aware.
 *
 * One instance reads a wallet's token transfers and its transactions from
 * whichever Blockscout v2 host serves the requested network, so the history
 * stage never has to know a host. The host map lives in `../chains` (the
 * registry); this file only asks the registry which host to use and never
 * carries its own map, so adding a chain is still one entry in one place.
 *
 * Wire-format assumptions, each confirmed against the live API:
 *
 * - Both list endpoints page 50 items at a time and return the next page's
 *   position in `next_page_params`. That object is stored verbatim as the
 *   cursor string (JSON), so a cursor written by an older run stays
 *   readable. Only `index` and `block_number` are sent back; the richer
 *   fields some chains add are ignored, which pages correctly everywhere.
 * - `token.decimals` is a string, not a number.
 * - `decoded_input.method_call` is populated only when the contract's ABI
 *   is known; otherwise the raw `method` (a hex selector) is the fallback.
 * - A token-transfer item carries no USD price, so `usdValue` stays null
 *   here. The price is another source's job, not this one's.
 *
 * Resilience, also from live behaviour:
 *
 * - Base and Polygon answer 403 (a Cloudflare "Just a moment..." challenge)
 *   intermittently; a pause and retry clears it, so a 403 is retried rather
 *   than treated as a permanent failure.
 * - Arbitrum's Blockscout is a broken server that answers 500/524. A 5xx
 *   that outlasts the shared client's own backoff is read as "this chain
 *   cannot answer right now" and returns an empty page instead of crashing.
 *
 * A transfer whose amount is not a valid integer is skipped (returned as
 * null) rather than coerced to a phantom zero, and counted as skipped by
 * the caller's loop, so a malformed amount can never crash a run.
 */
import type { Address, Network, TokenAddress, TxHash } from "../domain/types";
import { parseTokenAddress, parseTxHash } from "../domain/ids";
import { BLOCKSCOUT_HOSTS } from "../chains";
import { BLOCKSCOUT_MIN_INTERVAL_MS, HttpError, fetchJson } from "../net/http";
import type {
  FlowTick,
  Page,
  TxTick,
  WalletFlowSource,
  WalletTxSource,
} from "./ports";

// ---------------------------------------------------------------------------
// Pure helpers. Each reads a wire field defensively and gives an explicit
// default when the value is absent, empty, or malformed.
// ---------------------------------------------------------------------------

/**
 * Navigate a chain of object keys on `obj`, returning the leaf value, or
 * undefined as soon as any key is missing.
 */
function pick(obj: unknown, ...keys: string[]): unknown {
  let cur: unknown = obj;
  for (const key of keys) {
    if (typeof cur !== "object" || cur === null || !(key in cur)) return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

/** The value if it is a string, else null. */
function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/** Coerce a wire string/number to a non-negative integer, else 0. */
function toInt(value: unknown): number {
  if (value === null || value === undefined || value === "") return 0;
  const n = Number(value);
  return Number.isFinite(n) ? Math.floor(n) : 0;
}

/** Coerce a base-unit decimal string to a bigint, else 0n. */
function toBigInt(value: unknown): bigint {
  if (value === null || value === undefined || value === "") return 0n;
  try {
    return BigInt(value as string);
  } catch {
    return 0n;
  }
}

/**
 * Parse a base-unit amount into a bigint, or null when the wire value is
 * not a valid integer (missing, empty, or a non-integer form like "12.5"
 * or "1e3"). A null means the movement's size is unknown, so the caller
 * skips it rather than recording a phantom zero.
 */
function toBigIntOrNull(value: unknown): bigint | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "bigint") return value;
  if (typeof value === "number") return Number.isInteger(value) ? BigInt(value) : null;
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    try {
      return BigInt(value.trim());
    } catch {
      return null;
    }
  }
  return null;
}

/** Parse an ISO-8601 timestamp into unix seconds, else 0. */
function isoTimestampToUnixSeconds(iso: unknown): number {
  if (typeof iso !== "string" || iso === "") return 0;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? 0 : Math.floor(ms / 1000);
}

/** Parse a wire tx hash, or null when it is absent or malformed. */
function safeTxHash(raw: string | null | undefined, network: Network): TxHash | null {
  if (!raw) return null;
  try {
    return parseTxHash(raw, network);
  } catch {
    return null;
  }
}

/** Parse a wire token address, or null when it is absent or malformed. */
function safeTokenAddress(raw: string | null | undefined, network: Network): TokenAddress | null {
  if (!raw) return null;
  try {
    return parseTokenAddress(raw, network);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Wire shape and pagination.
// ---------------------------------------------------------------------------

/** A Blockscout v2 list response: `items` plus a raw `next_page_params`. */
interface BlockscoutPage {
  items?: unknown[];
  next_page_params?: unknown;
}

/** Resolve the API base URL for a network, or throw when none is wired. */
function blockscoutBase(network: Network): string {
  const host = BLOCKSCOUT_HOSTS[network];
  if (!host) throw new Error(`no Blockscout host wired for network: ${network}`);
  return `${host}/api/v2`;
}

/**
 * Serialize a raw `next_page_params` object into the cursor string. The
 * whole object is kept verbatim (as JSON) so a stored cursor stays readable
 * across runs; only `index` and `block_number` are ever sent back out.
 */
function cursorString(nextPageParams: unknown): string | null {
  if (nextPageParams == null) return null;
  return JSON.stringify(nextPageParams);
}

/** Build a URL, appending the cursor's `index`/`block_number` when present. */
function buildUrl(base: string, cursor: string | null): string {
  if (!cursor) return base;
  let params: unknown;
  try {
    params = JSON.parse(cursor);
  } catch {
    return base;
  }
  if (typeof params !== "object" || params === null) return base;
  const record = params as Record<string, unknown>;
  const parts: string[] = [];
  if (record.index != null) parts.push(`index=${encodeURIComponent(String(record.index))}`);
  if (record.block_number != null) {
    parts.push(`block_number=${encodeURIComponent(String(record.block_number))}`);
  }
  return parts.length ? `${base}?${parts.join("&")}` : base;
}

/**
 * Fetch one Blockscout page. The shared client already retries a 429, a
 * 5xx, and a Cloudflare challenge (a 403 "Just a moment...") with a pause;
 * this layer only adds what the client cannot: a 5xx that outlasts the
 * client's own attempts means the chain cannot answer right now (Arbitrum's
 * Blockscout is a broken server), so the page comes back null and the
 * caller moves on without crashing.
 */
async function fetchBlockscoutPage(url: string): Promise<BlockscoutPage | null> {
  try {
    return await fetchJson<BlockscoutPage>(url, {
      minIntervalMs: BLOCKSCOUT_MIN_INTERVAL_MS,
    });
  } catch (error) {
    if (error instanceof HttpError && error.status >= 500) {
      return null;
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Parsing at the boundary.
// ---------------------------------------------------------------------------

/**
 * Parse one Blockscout token-transfer item into a `FlowTick`, or null when
 * the wallet is neither the `from` nor the `to`, or when the amount is not
 * a valid integer (and is therefore skipped rather than faked).
 *
 * `usdValue` is null because a transfer item carries no price; the caller
 * resolves prices from the token source. For a native-coin movement the
 * `token` is null and decimals fall back to `total.decimals`.
 */
export function parseBlockscoutTransfer(
  raw: unknown,
  network: Network,
  wallet: Address,
): FlowTick | null {
  if (typeof raw !== "object" || raw === null) return null;
  const from = (asString(pick(raw, "from", "hash")) ?? "").toLowerCase();
  const to = (asString(pick(raw, "to", "hash")) ?? "").toLowerCase();
  const w = wallet.toLowerCase();
  let direction: "in" | "out";
  if (from === w) direction = "out";
  else if (to === w) direction = "in";
  else return null;
  const amount = toBigIntOrNull(pick(raw, "total", "value"));
  if (amount === null) return null;
  const txHash = safeTxHash(asString(pick(raw, "transaction_hash")), network);
  if (txHash === null) return null;
  return {
    network,
    wallet,
    txHash,
    blockNumber: toInt(pick(raw, "block_number")),
    blockTimestamp: isoTimestampToUnixSeconds(pick(raw, "timestamp")),
    token: safeTokenAddress(asString(pick(raw, "token", "address_hash")), network),
    symbol: asString(pick(raw, "token", "symbol")),
    decimals: toInt(pick(raw, "token", "decimals") ?? pick(raw, "total", "decimals")),
    direction,
    amountBaseUnits: amount,
    usdValue: null,
  };
}

/**
 * Parse one Blockscout address-transaction item into a `TxTick`, or null
 * when the item is not an object or its hash is absent or malformed.
 *
 * `method` prefers `decoded_input.method_call`, falling back to the raw
 * `method` (a hex selector) when the ABI is unknown. `gasPrice` comes from
 * `max_fee_per_gas` (wei). `gasUsed` and `gasLimit` are not present on this
 * endpoint, and `feeUsd` is null because the source gives wei with no USD
 * price at this layer.
 */
export function parseBlockscoutTransaction(
  raw: unknown,
  network: Network,
  wallet: Address,
): TxTick | null {
  if (typeof raw !== "object" || raw === null) return null;
  const txHash = safeTxHash(asString(pick(raw, "hash")), network);
  if (txHash === null) return null;
  const methodCall = asString(pick(raw, "decoded_input", "method_call"));
  const rawMethod = asString(pick(raw, "method"));
  const maxFee = pick(raw, "max_fee_per_gas");
  return {
    network,
    wallet,
    txHash,
    blockNumber: toInt(pick(raw, "block_number")),
    blockTimestamp: isoTimestampToUnixSeconds(pick(raw, "timestamp")),
    method: methodCall ?? rawMethod,
    nonce: pick(raw, "nonce") == null ? null : toInt(pick(raw, "nonce")),
    gasUsed: null,
    gasLimit: null,
    gasPrice: maxFee == null ? null : toBigInt(maxFee),
    feeUsd: null,
    feeNative: null,
  };
}

// ---------------------------------------------------------------------------
// The adapter.
// ---------------------------------------------------------------------------

/**
 * A wallet's token flows and transactions on every chain that has a
 * Blockscout host, keylessly. The constructor takes no arguments: the host
 * per network is read from the registry in `../chains`.
 */
export class Blockscout implements WalletFlowSource, WalletTxSource {
  /** Fetch one page (50) of a wallet's token transfers, newest first. */
  async walletFlows(
    network: Network,
    wallet: Address,
    cursor: string | null,
  ): Promise<Page<FlowTick>> {
    const url = buildUrl(
      `${blockscoutBase(network)}/addresses/${wallet}/token-transfers`,
      cursor,
    );
    const body = await fetchBlockscoutPage(url);
    if (body == null) return { items: [], next: null };
    const items: FlowTick[] = [];
    for (const item of body.items ?? []) {
      const tick = parseBlockscoutTransfer(item, network, wallet);
      if (tick) items.push(tick);
    }
    return { items, next: cursorString(body.next_page_params) };
  }

  /** Fetch one page (50) of a wallet's transactions, newest first. */
  async walletTransactions(
    network: Network,
    wallet: Address,
    cursor: string | null,
  ): Promise<Page<TxTick>> {
    const url = buildUrl(`${blockscoutBase(network)}/addresses/${wallet}/transactions`, cursor);
    const body = await fetchBlockscoutPage(url);
    if (body == null) return { items: [], next: null };
    const items: TxTick[] = [];
    for (const item of body.items ?? []) {
      const tick = parseBlockscoutTransaction(item, network, wallet);
      if (tick) items.push(tick);
    }
    return { items, next: cursorString(body.next_page_params) };
  }
}
