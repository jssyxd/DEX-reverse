/**
 * The Solana history source.
 *
 * Reads a wallet's token movements and transactions from the keyless public
 * RPC at api.mainnet-beta.solana.com. A wallet's signature list is walked
 * with `getSignaturesForAddress`, and each signature's movement is recovered
 * from the pre and post token balances of `getTransaction`, which already
 * carry base-unit amounts and decimals, so no separate decimals lookup is
 * needed on this path.
 */
import { parseTxHash, parseTokenAddress } from "../domain/ids";
import type { Address, Network, TokenAddress, TxHash } from "../domain/types";
import type { FlowTick, Page, TxTick, WalletFlowSource, WalletTxSource } from "./ports";
import { SOLANA_RPC_URL, SOLANA_RPC_URLS } from "../chains";
import type { SolanaTokenMetadataMap } from "./solana-token-metadata";

/** How many signatures to ask for per page. */
export const SOLANA_PAGE_SIZE = 1000;

/** Well-known Solana program ids and the labels the log and reports use. */
export const SOLANA_PROGRAM_LABELS: Readonly<Record<string, string>> = {
  JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4: "Jupiter Aggregator v6",
  "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P": "Pump.fun",
  "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8": "Raydium AMM v4",
  CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK: "Raydium CLMM",
  whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc: "Orca Whirlpool",
  LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo: "Meteora DLMM",
  "11111111111111111111111111111111": "System Program",
  TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA: "SPL Token Program",
  ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL: "Associated Token Account",
  ComputeBudget111111111111111111111111111111: "Compute Budget",
};

/** Program ids that frame a transaction rather than naming a protocol. */
const INFRA_PROGRAM_IDS = new Set([
  "11111111111111111111111111111111",
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
  "ComputeBudget111111111111111111111111111111",
]);

/** Known Solana mint addresses and their symbols. */
const SOLANA_MINT_SYMBOLS: Readonly<Record<string, string>> = {
  "So11111111111111111111111111111111111111112": "WSOL",
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: "USDC",
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: "USDT",
};

export interface SolanaHistoryOptions {
  rpcUrl?: string;
  /** Endpoint rotation list; defaults to the keyless mirrors. */
  rpcUrls?: string[];
  pageSize?: number;
  /** Transport override, for tests that must not hit the network. */
  call?: (method: string, params: unknown[]) => Promise<unknown>;
  /** Max `getTransaction` calls in flight per page. Default 5. */
  concurrency?: number;
  /** Drop signatures older than this unix time; the walk stops at the cutoff. */
  sinceSec?: number;
  /** Token metadata used for symbol resolution beyond the built-in mints. */
  tokenMetadata?: SolanaTokenMetadataMap;
}

/** A signature list entry, the walk unit of `getSignaturesForAddress`. */
interface SignatureEntry {
  signature: string;
  slot: number;
  blockTime: number;
  err: unknown;
}

/** A parsed account's token balance as the RPC reports it. */
interface TokenBalance {
  mint: string;
  owner: string;
  amount: string;
  decimals: number;
}

/** A parsed `getTransaction` result, reduced to what the adapter needs. */
interface ParsedTransaction {
  signature: string;
  slot: number;
  blockTime: number;
  /** The wallet's token balances before the transaction. */
  pre: TokenBalance[];
  /** The wallet's token balances after the transaction. */
  post: TokenBalance[];
  /** The wallet's native lamport balance before and after. */
  preLamports: bigint | null;
  postLamports: bigint | null;
  computeUnitsConsumed: bigint | null;
  /** The transaction fee in lamports, when the RPC reported it. */
  fee: bigint | null;
  /** True when this wallet is the fee payer (first signer). */
  isFeePayer: boolean;
  /** Program ids touched by the transaction, top-level then inner, unique. */
  programs: string[];
}


/**
 * The default JSON-RPC transport.
 *
 * The public endpoint drops connections under load, so a call is retried
 * with a pause before it fails, and calls are spaced so a burst of
 * `getTransaction` walks does not provoke a drop.
 */
export function defaultRpcCall(rpcUrl: string | string[]) {
  const urls = Array.isArray(rpcUrl) ? rpcUrl : [rpcUrl];
  let last = 0;
  let preferred = 0;
  const minIntervalMs = 60;

  return async (method: string, params: unknown[]): Promise<unknown> => {
    let lastError: Error | null = null;
    const startIndex = preferred;
    for (let attempt = 0; ; attempt++) {
      const index = (startIndex + attempt) % urls.length;
      const url = urls[index]!;
      const now = Date.now();
      const wait = last + minIntervalMs - now;
      if (wait > 0) await sleep(wait);
      last = Date.now();
      try {
        const response = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          signal: AbortSignal.timeout(30_000),
        });
        const text = await response.text();
        if (!response.ok) {
          throw new Error(
            `Solana RPC HTTP ${response.status} from ${new URL(url).host}: ${text.slice(0, 160)}`,
          );
        }
        const body = JSON.parse(text) as { error?: { message?: string; code?: number } };
        if (
          body.error &&
          (body.error.code === 429 ||
            body.error.code === -32020 ||
            /rate|limit|too many|overload|not found/i.test(body.error.message ?? ""))
        ) {
          throw new Error(
            `Solana RPC error from ${new URL(url).host}: ${body.error.code ?? "?"} ${body.error.message ?? ""}`,
          );
        }
        preferred = index;
        return body as unknown;
      } catch (error) {
        if (urls.length > 1) preferred = (index + 1) % urls.length;
        lastError = error instanceof Error ? error : new Error(String(error));
        if (attempt >= Math.max(3, urls.length * 2)) throw lastError;
        await sleep(400 * 2 ** Math.min(attempt, 4));
      }
    }
  };
}

function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

/** Process `items` with at most `limit` in flight, preserving input order. */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  async function worker(): Promise<void> {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await fn(items[index] as T);
    }
  }
  const width = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: width }, worker));
  return results;
}

/** Serialize the cursor as the `before` signature. */
export function serializeCursor(signature: string): string {
  return signature;
}

/** The `before` signature a cursor names, or null for the first page. */
export function parseCursor(cursor: string | null): string | null {
  return cursor === null || cursor === "" ? null : cursor;
}

/** The base58 glyph set, excluding the ambiguous 0, O, I, l. */
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{87,88}$/;

/** Parse a signature list entry, or null when it is not one. */
export function parseSignatureEntry(raw: unknown): SignatureEntry | null {
  if (typeof raw !== "object" || raw === null) return null;
  const signature = (raw as Record<string, unknown>).signature;
  const slot = (raw as Record<string, unknown>).slot;
  if (typeof signature !== "string" || !BASE58.test(signature)) return null;
  return {
    signature,
    slot: typeof slot === "number" ? slot : 0,
    blockTime: typeof (raw as Record<string, unknown>).blockTime === "number"
      ? ((raw as Record<string, unknown>).blockTime as number)
      : 0,
    err: (raw as Record<string, unknown>).err,
  };
}

/** Read a base-unit field as bigint, or null when it is not one. */
function bigintField(raw: unknown): bigint | null {
  if (typeof raw === "string") {
    if (raw === "") return null;
    try {
      return BigInt(raw);
    } catch {
      return null;
    }
  }
  if (typeof raw === "number" && Number.isSafeInteger(raw)) return BigInt(raw);
  return null;
}

/** Read a field as a non-negative integer, or null. */
function intField(raw: unknown): number | null {
  if (typeof raw !== "number") return null;
  return Number.isFinite(raw) ? Math.floor(raw) : null;
}

/** Read a token balance, or null when it is not one. */
function parseTokenBalance(raw: unknown): TokenBalance | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const ui = record.uiTokenAmount as Record<string, unknown> | undefined;
  const mint = record.mint;
  const owner = record.owner;
  const amount = ui?.amount;
  if (typeof mint !== "string" || typeof owner !== "string") return null;
  const parsedAmount = bigintField(amount);
  if (parsedAmount === null) return null;
  return {
    mint,
    owner,
    amount: amount as string,
    decimals: intField(ui?.decimals) ?? 0,
  };
}

/** The account-key index of a wallet, or null when it is not an account. */
function walletAccountIndex(accountKeys: unknown, wallet: string): number | null {
  if (!Array.isArray(accountKeys)) return null;
  for (let index = 0; index < accountKeys.length; index++) {
    const key = accountKeys[index];
    const pubkey = typeof key === "object" && key !== null
      ? (key as Record<string, unknown>).pubkey
      : key;
    if (typeof pubkey === "string" && pubkey === wallet) return index;
  }
  return null;
}

/**
 * Whether `wallet` is the fee payer, which is the first signer of the
 * transaction. The wire key may be an object `{ pubkey, signer }` or a plain
 * string, and only a signer at index zero is the fee payer.
 */
export function isFeePayer(accountKeys: unknown, wallet: string): boolean {
  if (!Array.isArray(accountKeys)) return false;
  const first = accountKeys[0];
  const pubkey = typeof first === "object" && first !== null
    ? (first as Record<string, unknown>).pubkey
    : first;
  if (pubkey !== wallet) return false;
  const signer = typeof first === "object" && first !== null
    ? (first as Record<string, unknown>).signer
    : false;
  return signer === true;
}

/**
 * The first non-infra program's label, falling back to its raw id, then the
 * first program's raw id. Returns null when the transaction named no program.
 */
export function detectProgramLabel(programs: readonly string[]): string | null {
  for (const programId of programs) {
    const label = SOLANA_PROGRAM_LABELS[programId];
    if (label !== undefined && !INFRA_PROGRAM_IDS.has(programId)) return label;
  }
  const nonInfra = programs.find((programId) => !INFRA_PROGRAM_IDS.has(programId));
  if (nonInfra !== undefined) return SOLANA_PROGRAM_LABELS[nonInfra] ?? nonInfra;
  return programs[0] ?? null;
}

/** The public key a message account key names, whether string or object. */
function accountKeyPubkey(key: unknown): string | null {
  if (typeof key === "string") return key;
  if (typeof key !== "object" || key === null) return null;
  const pubkey = (key as Record<string, unknown>).pubkey;
  return typeof pubkey === "string" ? pubkey : null;
}

/** The program id one instruction names, or null when malformed. */
function instructionProgramId(instruction: unknown, accountKeys: readonly unknown[]): string | null {
  if (typeof instruction !== "object" || instruction === null) return null;
  const record = instruction as Record<string, unknown>;
  if (typeof record.programId === "string" && record.programId !== "") return record.programId;
  const rawIndex = record.programIdIndex;
  if (typeof rawIndex !== "number" || !Number.isInteger(rawIndex) || rawIndex < 0) return null;
  return accountKeyPubkey(accountKeys[rawIndex]);
}

/** Unique program ids from the top-level instructions, then inner groups. */
function collectPrograms(
  message: Record<string, unknown> | undefined,
  meta: Record<string, unknown> | undefined,
): string[] {
  const programs = new Set<string>();
  if (!message) return [];
  const accountKeys = Array.isArray(message.accountKeys) ? message.accountKeys : [];
  const addInstructions = (raw: unknown): void => {
    if (!Array.isArray(raw)) return;
    for (const instruction of raw) {
      const programId = instructionProgramId(instruction, accountKeys);
      if (programId !== null) programs.add(programId);
    }
  };
  const addInnerGroups = (raw: unknown): void => {
    if (!Array.isArray(raw)) return;
    for (const group of raw) {
      if (typeof group !== "object" || group === null) continue;
      addInstructions((group as Record<string, unknown>).instructions);
    }
  };
  addInstructions(message.instructions);
  addInnerGroups(message.innerInstructions);
  addInnerGroups(meta?.innerInstructions);
  return [...programs];
}

/**
 * Parse a `getTransaction` result into the wallet's balances.
 *
 * The movement of a wallet is the difference between its balances before
 * and after the transaction. Token balances already name the owner, so the
 * wallet's mints are read directly. Native SOL is the lamport difference
 * at the wallet's account-key index.
 */
export function parseTransactionBalances(
  raw: unknown,
  wallet: string,
  signature: string,
): ParsedTransaction | null {
  if (typeof raw !== "object" || raw === null) return null;
  const result = (raw as Record<string, unknown>).result as Record<string, unknown> | undefined;
  if (!result || typeof result !== "object") return null;
  const meta = result.meta as Record<string, unknown> | undefined;
  if (!meta || typeof meta !== "object") return null;

  const pre = (Array.isArray(meta.preTokenBalances) ? meta.preTokenBalances : [])
    .map(parseTokenBalance)
    .filter((balance): balance is TokenBalance => balance !== null && balance.owner === wallet);
  const post = (Array.isArray(meta.postTokenBalances) ? meta.postTokenBalances : [])
    .map(parseTokenBalance)
    .filter((balance): balance is TokenBalance => balance !== null && balance.owner === wallet);

  const transaction = result.transaction as Record<string, unknown> | undefined;
  const message = transaction?.message as Record<string, unknown> | undefined;
  const accountKeys = message?.accountKeys;
  const index = walletAccountIndex(accountKeys, wallet);
  const preLamports = index !== null
    ? bigintField((meta.preBalances as unknown[] | undefined)?.[index])
    : null;
  const postLamports = index !== null
    ? bigintField((meta.postBalances as unknown[] | undefined)?.[index])
    : null;

  return {
    signature,
    slot: typeof result.slot === "number" ? result.slot : 0,
    blockTime: typeof result.blockTime === "number" ? result.blockTime : 0,
    pre,
    post,
    preLamports,
    postLamports,
    computeUnitsConsumed: bigintField(meta.computeUnitsConsumed),
    fee: bigintField(meta.fee),
    isFeePayer: isFeePayer(accountKeys, wallet),
    programs: collectPrograms(message, meta),
  };
}

/** The movements of one mint across a transaction. */
function mintMovements(
  balances: ParsedTransaction,
  network: Network,
  wallet: Address,
  tokenMetadata: SolanaTokenMetadataMap | undefined,
): FlowTick[] {
  const byMint = new Map<string, { pre: bigint; post: bigint; decimals: number }>();
  for (const balance of balances.pre) {
    const current = byMint.get(balance.mint) ?? { pre: 0n, post: 0n, decimals: balance.decimals };
    current.pre = BigInt(balance.amount);
    if (balance.decimals > 0) current.decimals = balance.decimals;
    byMint.set(balance.mint, current);
  }
  for (const balance of balances.post) {
    const current = byMint.get(balance.mint) ?? { pre: 0n, post: 0n, decimals: balance.decimals };
    current.post = BigInt(balance.amount);
    if (balance.decimals > 0) current.decimals = balance.decimals;
    byMint.set(balance.mint, current);
  }

  const movements: FlowTick[] = [];
  for (const [mint, { pre, post, decimals }] of byMint) {
    const delta = post - pre;
    if (delta === 0n) continue;
    movements.push({
      network,
      wallet,
      txHash: parseTxHash(balances.signature, network),
      blockNumber: balances.slot,
      blockTimestamp: balances.blockTime,
      token: parseTokenAddress(mint, network),
      symbol: SOLANA_MINT_SYMBOLS[mint] ?? tokenMetadata?.[mint]?.symbol ?? null,
      decimals,
      direction: delta > 0n ? "in" : "out",
      amountBaseUnits: delta < 0n ? -delta : delta,
      usdValue: null,
    });
  }
  return movements;
}

/** The native SOL movement of a wallet across a transaction. */
function nativeSolMovement(
  balances: ParsedTransaction,
  network: Network,
  wallet: Address,
): FlowTick | null {
  if (balances.preLamports === null || balances.postLamports === null) return null;
  let delta = balances.postLamports - balances.preLamports;
  if (delta === 0n) return null;
  // The fee payer's post-balance already had the fee deducted, so an out
  // delta counts the fee as value the wallet "spent". Remove it, leaving a
  // fee-only transaction with no movement.
  if (balances.isFeePayer && delta < 0n && balances.fee !== null) {
    delta += balances.fee;
  }
  if (delta === 0n) return null;
  return {
    network,
    wallet,
    txHash: parseTxHash(balances.signature, network),
    blockNumber: balances.slot,
    blockTimestamp: balances.blockTime,
    token: null,
    symbol: "SOL",
    decimals: 9,
    direction: delta > 0n ? "in" : "out",
    amountBaseUnits: delta < 0n ? -delta : delta,
    usdValue: null,
  };
}

/**
 * The Solana history source.
 *
 * Stateless per call; the store owns the cursor. A memo keyed by signature
 * lets the two streams the history stage reads share one `getTransaction`
 * per signature.
 */
export class SolanaHistory implements WalletFlowSource, WalletTxSource {
  private readonly pageSize: number;
  private readonly concurrency: number;
  private readonly sinceSec: number | null;
  private readonly tokenMetadata: SolanaTokenMetadataMap | undefined;
  private readonly call: (method: string, params: unknown[]) => Promise<unknown>;
  /** `${wallet}:${signature}` to parsed transaction, shared across streams. */
  private readonly memo = new Map<string, ParsedTransaction>();
  /** `${wallet}:${cursor}` to signature page, shared across streams. */
  private readonly signaturePages = new Map<
    string,
    { entries: SignatureEntry[]; next: string | null }
  >();

  constructor(options: SolanaHistoryOptions = {}) {
    const rpcUrls = options.rpcUrl
      ? [options.rpcUrl]
      : (options.rpcUrls ?? [SOLANA_RPC_URL, ...SOLANA_RPC_URLS.slice(1)]);
    const envPageSize = Number(process.env.SOLANA_PAGE_SIZE);
    this.pageSize =
      options.pageSize ??
      (Number.isSafeInteger(envPageSize) && envPageSize > 0
        ? envPageSize
        : SOLANA_PAGE_SIZE);
    this.concurrency = options.concurrency ?? 5;
    this.sinceSec =
      options.sinceSec !== undefined && Number.isFinite(options.sinceSec)
        ? options.sinceSec
        : null;
    this.tokenMetadata = options.tokenMetadata;
    this.call = options.call ?? defaultRpcCall(rpcUrls);
  }

  async walletFlows(
    network: Network,
    wallet: Address,
    cursor: string | null,
  ): Promise<Page<FlowTick>> {
    const signatures = await this.walkSignatures(wallet, cursor);
    const parsedTxs = await mapLimit(
      signatures.entries,
      this.concurrency,
      (entry) => this.transaction(network, wallet, entry),
    );
    const flows: FlowTick[] = [];
    for (const parsed of parsedTxs) {
      if (!parsed) continue;
      flows.push(...mintMovements(parsed, network, wallet, this.tokenMetadata));
      const native = nativeSolMovement(parsed, network, wallet);
      if (native) flows.push(native);
    }
    return { items: flows, next: signatures.next, provider: "solana" };
  }

  async walletTransactions(
    network: Network,
    wallet: Address,
    cursor: string | null,
  ): Promise<Page<TxTick>> {
    const signatures = await this.walkSignatures(wallet, cursor);
    const parsedTxs = await mapLimit(
      signatures.entries,
      this.concurrency,
      (entry) => this.transaction(network, wallet, entry),
    );
    const ticks: TxTick[] = [];
    for (const parsed of parsedTxs) {
      if (!parsed) continue;
      ticks.push({
        network,
        wallet,
        txHash: parseTxHash(parsed.signature, network),
        blockNumber: parsed.slot,
        blockTimestamp: parsed.blockTime,
        method: parsed.isFeePayer ? detectProgramLabel(parsed.programs) : null,
        nonce: null,
        gasUsed: parsed.computeUnitsConsumed,
        gasLimit: null,
        gasPrice: null,
        feeUsd: null,
        feeNative: parsed.fee,
      });
    }
    return { items: ticks, next: signatures.next, provider: "solana" };
  }

  /** Walk one page of the signature list, newest first. */
  private async walkSignatures(
    wallet: Address,
    cursor: string | null,
  ): Promise<{ entries: SignatureEntry[]; next: string | null }> {
    const cacheKey = `${wallet}:${cursor ?? ""}`;
    const cached = this.signaturePages.get(cacheKey);
    if (cached) return cached;
    const body = (await this.call("getSignaturesForAddress", [
      wallet,
      { limit: this.pageSize, ...(cursor === null ? {} : { before: parseCursor(cursor) }) },
    ])) as { result?: unknown; error?: { code?: number; message?: string } };

    if (body.error || !Array.isArray(body.result)) {
      const detail = body.error
        ? `${body.error.code ?? "?"} ${body.error.message ?? JSON.stringify(body.error)}`
        : "result is not an array";
      throw new Error(`Solana getSignaturesForAddress failed for ${wallet}: ${detail}`);
    }
    const entries = body.result
      .map(parseSignatureEntry)
      .filter((entry): entry is SignatureEntry => entry !== null);

    const cutoff = this.sinceSec;
    // Any known entry older than the window means this page crossed the
    // cutoff, so the walk ends here even if the page was full.
    const reachedCutoff =
      cutoff !== null &&
      entries.some((entry) => entry.blockTime > 0 && entry.blockTime < cutoff);

    // A failed signature names a transaction that never happened, and an
    // entry older than the window is outside it. Unknown block times stay
    // conservative and are fetched.
    const live = entries.filter(
      (entry) =>
        entry.err === null &&
        !(cutoff !== null && entry.blockTime > 0 && entry.blockTime < cutoff),
    );

    // The cursor names the last raw signature of a full page; filtering
    // must not shorten the page count or lose pagination. A short page
    // means the walk reached the beginning.
    const next = reachedCutoff
      ? null
      : entries.length === this.pageSize
        ? entries[entries.length - 1]?.signature ?? null
        : null;

    const page = { entries: live, next };
    if (this.signaturePages.size > 20_000) this.signaturePages.clear();
    this.signaturePages.set(cacheKey, page);
    return page;
  }

  /** Fetch and parse one transaction, memoized by wallet and signature. */
  private async transaction(
    network: Network,
    wallet: Address,
    entry: SignatureEntry,
  ): Promise<ParsedTransaction | null> {
    const key = `${wallet}:${entry.signature}`;
    const cached = this.memo.get(key);
    if (cached) return cached;
    const body = (await this.call("getTransaction", [
      entry.signature,
      { encoding: "jsonParsed", maxSupportedTransactionVersion: 1 },
    ])) as { result?: unknown; error?: { code?: number; message?: string } };
    if (body.error) {
      throw new Error(
        `Solana getTransaction failed for ${entry.signature}: ${body.error.code ?? "?"} ${body.error.message ?? ""}`,
      );
    }
    const parsed = parseTransactionBalances(body, wallet, entry.signature);
    if (parsed) {
      if (this.memo.size > 50_000) this.memo.clear();
      this.memo.set(key, parsed);
    }
    return parsed;
  }
}
