/**
 * Solana token metadata fetched from Jupiter's keyless tokens-v2 API.
 *
 * A cache file maps mint to its normalized metadata so symbol resolution and
 * liquidity/spam screening work offline once the mints have been fetched.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

export interface SolanaTokenMetadata {
  mint: string;
  symbol: string | null;
  name: string | null;
  decimals: number | null;
  isVerified: boolean;
  liquidityUsd: number | null;
  firstPoolId: string | null;
  tags: string[];
}

export type SolanaTokenMetadataMap = Readonly<Record<string, SolanaTokenMetadata>>;

export interface FetchSolanaTokenMetadataOptions {
  cachePath?: string;
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  concurrency?: number;
  maxRetries?: number;
  retryDelayMs?: number;
}

export interface FetchSolanaTokenMetadataResult {
  tokens: SolanaTokenMetadataMap;
  fetched: number;
  cached: number;
  missing: number;
  errors: string[];
}

const DEFAULT_BASE_URL = "https://lite-api.jup.ag";
const DEFAULT_CONCURRENCY = 2;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_RETRY_DELAY_MS = 500;
const MAX_RETRY_AFTER_MS = 5000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function nonNegativeIntOrNull(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (!Number.isInteger(value) || value < 0) return null;
  return value;
}

function finiteNumberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

function firstPoolIdFrom(raw: unknown): string | null {
  if (!isRecord(raw)) return null;
  const id = raw.id;
  return typeof id === "string" && id.trim() !== "" ? id : null;
}

function normalizeMetadata(record: Record<string, unknown>, mint: string): SolanaTokenMetadata {
  const liquidity = record.liquidityUsd !== undefined ? record.liquidityUsd : record.liquidity;
  const firstPoolId =
    record.firstPoolId !== undefined
      ? typeof record.firstPoolId === "string" && record.firstPoolId.trim() !== ""
        ? record.firstPoolId
        : null
      : firstPoolIdFrom(record.firstPool);
  return {
    mint,
    symbol: textOrNull(record.symbol),
    name: textOrNull(record.name),
    decimals: nonNegativeIntOrNull(record.decimals),
    isVerified: record.isVerified === true,
    liquidityUsd: finiteNumberOrNull(liquidity),
    firstPoolId,
    tags: stringArray(record.tags),
  };
}

/** Parse one Jupiter tokens-v2 item, or null when it names no mint. */
export function parseJupiterToken(raw: unknown): SolanaTokenMetadata | null {
  if (!isRecord(raw)) return null;
  const id = raw.id;
  if (typeof id !== "string" || id.trim() === "") return null;
  return normalizeMetadata(raw, id);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Read and validate a metadata cache file written by this module. */
export function loadSolanaTokenMetadataFile(path: string): SolanaTokenMetadataMap {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new Error(`cannot read token metadata file ${path}: ${errorMessage(error)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`invalid JSON in token metadata file ${path}: ${errorMessage(error)}`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`invalid token metadata file ${path}: expected an object`);
  }
  if (typeof parsed.updatedAt !== "string") {
    throw new Error(`invalid token metadata file ${path}: updatedAt must be a string`);
  }
  if (!isRecord(parsed.tokens)) {
    throw new Error(`invalid token metadata file ${path}: tokens must be an object`);
  }
  const tokens: Record<string, SolanaTokenMetadata> = {};
  for (const [key, value] of Object.entries(parsed.tokens)) {
    if (!isRecord(value)) {
      throw new Error(`invalid token metadata file ${path}: token ${key} must be an object`);
    }
    const mint = value.mint;
    if (typeof mint !== "string" || mint.trim() === "" || mint !== key) {
      throw new Error(`invalid token metadata file ${path}: token ${key} has an invalid mint`);
    }
    tokens[key] = normalizeMetadata(value, mint);
  }
  return tokens;
}

/** Whether a token has a first pool with positive finite USD liquidity. */
export function tokenHasLiquidity(meta: SolanaTokenMetadata | undefined): boolean {
  if (meta === undefined) return false;
  return (
    meta.firstPoolId !== null &&
    meta.liquidityUsd !== null &&
    Number.isFinite(meta.liquidityUsd) &&
    meta.liquidityUsd > 0
  );
}

/** Whether metadata exists but shows neither liquidity nor verification. */
export function isLikelySpamToken(meta: SolanaTokenMetadata | undefined): boolean {
  if (meta === undefined) return false;
  return !tokenHasLiquidity(meta) && !meta.isVerified;
}

async function mapWithConcurrency<T>(
  items: readonly string[],
  limit: number,
  fn: (item: string) => Promise<T>,
): Promise<T[]> {
  const results = new Array<T>(items.length);
  let next = 0;
  async function worker(): Promise<void> {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await fn(items[index] as string);
    }
  }
  const width = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: width }, worker));
  return results;
}

function normalizeMaxRetries(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_MAX_RETRIES;
  return Math.max(0, Math.floor(value));
}

function normalizeRetryDelayMs(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_RETRY_DELAY_MS;
  return Math.max(0, value);
}

function parseRetryAfterMs(header: string | null): number | null {
  if (header === null) return null;
  const trimmed = header.trim();
  if (trimmed === "") return null;
  const seconds = Number(trimmed);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchOneJupiterToken(
  mint: string,
  baseUrl: string,
  fetchImpl: typeof fetch,
  maxRetries: number,
  retryDelayMs: number,
): Promise<{ mint: string; metadata: SolanaTokenMetadata | null; error?: string }> {
  const url = `${baseUrl}/tokens/v2/search?query=${encodeURIComponent(mint)}`;
  let lastError = "unknown error";
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    let error: string | null = null;
    let retryable = false;
    let retryAfterMs: number | null = null;
    try {
      const response = await fetchImpl(url, { headers: { accept: "application/json" } });
      if (!response.ok) {
        error = `HTTP ${response.status}`;
        retryable =
          response.status === 429 ||
          (response.status >= 500 && response.status <= 599);
        if (response.status === 429) {
          retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
        }
      } else {
        let body: unknown = undefined;
        try {
          body = await response.json();
        } catch (jsonError) {
          error = `invalid JSON response: ${errorMessage(jsonError)}`;
          retryable = true;
        }
        if (error === null) {
          if (!Array.isArray(body)) {
            return { mint, metadata: null, error: "response is not an array" };
          }
          for (const raw of body) {
            const parsed = parseJupiterToken(raw);
            if (parsed !== null && parsed.mint === mint) {
              return { mint, metadata: parsed };
            }
          }
          return { mint, metadata: null };
        }
      }
    } catch (networkError) {
      error = errorMessage(networkError);
      retryable = true;
    }
    lastError = error ?? "unknown error";
    if (!retryable || attempt === maxRetries) {
      return { mint, metadata: null, error: lastError };
    }
    const delayMs = retryAfterMs ?? retryDelayMs * 2 ** attempt;
    if (delayMs > 0) await sleep(delayMs);
  }
  return { mint, metadata: null, error: lastError };
}

/**
 * Fetch metadata for the given mints, reusing an optional cache file first.
 *
 * HTTP, network, and JSON failures for one mint are recorded in `errors` and
 * do not stop the others. The cache is rewritten atomically when a path is
 * given, preserving entries already cached for mints outside this request.
 */
export async function fetchSolanaTokenMetadata(
  mints: readonly string[],
  options: FetchSolanaTokenMetadataOptions = {},
): Promise<FetchSolanaTokenMetadataResult> {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of mints) {
    const mint = raw.trim();
    if (mint === "" || seen.has(mint)) continue;
    seen.add(mint);
    unique.push(mint);
  }

  const tokens: Record<string, SolanaTokenMetadata> = {};
  if (options.cachePath !== undefined && existsSync(options.cachePath)) {
    Object.assign(tokens, loadSolanaTokenMetadataFile(options.cachePath));
  }

  const toFetch: string[] = [];
  let cached = 0;
  for (const mint of unique) {
    if (tokens[mint] !== undefined) cached += 1;
    else toFetch.push(mint);
  }

  const rawConcurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  const concurrency = Number.isFinite(rawConcurrency)
    ? Math.max(1, Math.floor(rawConcurrency))
    : DEFAULT_CONCURRENCY;
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  const maxRetries = normalizeMaxRetries(options.maxRetries);
  const retryDelayMs = normalizeRetryDelayMs(options.retryDelayMs);

  const results = await mapWithConcurrency(toFetch, concurrency, (mint) =>
    fetchOneJupiterToken(mint, baseUrl, fetchImpl, maxRetries, retryDelayMs),
  );

  let fetched = 0;
  let missing = 0;
  const errors: string[] = [];
  for (const result of results) {
    if (result.metadata !== null) {
      tokens[result.mint] = result.metadata;
      fetched += 1;
    } else if (result.error !== undefined) {
      errors.push(`${result.mint}: ${result.error}`);
      missing += 1;
    } else {
      missing += 1;
    }
  }

  if (options.cachePath !== undefined) {
    const path = options.cachePath;
    mkdirSync(dirname(path), { recursive: true });
    const body = JSON.stringify(
      { updatedAt: new Date().toISOString(), tokens },
      null,
      2,
    );
    const tmpPath = `${path}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmpPath, `${body}\n`, "utf8");
    renameSync(tmpPath, path);
  }

  return { tokens, fetched, cached, missing, errors };
}
