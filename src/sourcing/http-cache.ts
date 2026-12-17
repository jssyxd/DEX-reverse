/**
 * Optional on-disk response cache for manifest HTTP fetches.
 *
 * The cache key is a SHA-256 over `{ method, url, body }` only; request
 * headers (and therefore API-key secrets) never enter the key or the cache
 * file. Entries store only parsed payloads/text for successful responses and
 * are rejected (treated as a miss) when malformed, for another key/kind,
 * expired, or timestamped in the future.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "./guards";

export interface HttpCacheOptions {
  /** Directory holding one JSON file per cached request. */
  dir: string;
  /** Freshness window in seconds; default 3600. `0` disables the cache. */
  ttlSeconds?: number;
  /** Injectable clock (ms epoch) used by tests; default `Date.now`. */
  now?: () => number;
}

export type HttpCacheKind = "json" | "html";

export interface HttpCacheKeyInput {
  method: string;
  url: string;
  body?: string;
}

const CACHE_VERSION = 1;
const DEFAULT_TTL_SECONDS = 3600;

let tmpCounter = 0;

/** Deterministic cache key from method, URL, and request body only. */
export function cacheKey(input: HttpCacheKeyInput): string {
  const material = JSON.stringify({
    v: CACHE_VERSION,
    method: input.method.toUpperCase(),
    url: input.url,
    body: input.body ?? null,
  });
  return createHash("sha256").update(material).digest("hex");
}

export class HttpCache {
  readonly dir: string;
  readonly ttlSeconds: number;
  private readonly now: () => number;

  constructor(options: HttpCacheOptions) {
    if (typeof options.dir !== "string" || options.dir.trim() === "") {
      throw new Error("cache dir must be a non-empty path");
    }
    const ttl = options.ttlSeconds ?? DEFAULT_TTL_SECONDS;
    if (typeof ttl !== "number" || !Number.isFinite(ttl) || ttl < 0) {
      throw new Error("cache ttlSeconds must be a non-negative finite number");
    }
    this.dir = options.dir;
    this.ttlSeconds = ttl;
    this.now = options.now ?? Date.now;
  }

  get enabled(): boolean {
    return this.ttlSeconds > 0;
  }

  private entryPath(key: string): string {
    return join(this.dir, `${key}.json`);
  }

  read<T>(kind: HttpCacheKind, input: HttpCacheKeyInput): T | undefined {
    if (!this.enabled) return undefined;
    const key = cacheKey(input);
    let text: string;
    try {
      text = readFileSync(this.entryPath(key), "utf8");
    } catch {
      return undefined;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return undefined;
    }
    if (!isRecord(parsed)) return undefined;
    if (parsed.version !== CACHE_VERSION) return undefined;
    if (parsed.key !== key) return undefined;
    if (parsed.kind !== kind) return undefined;
    if (typeof parsed.storedAt !== "number" || !Number.isFinite(parsed.storedAt)) return undefined;
    const ageMs = this.now() - parsed.storedAt;
    if (ageMs < 0 || ageMs >= this.ttlSeconds * 1000) return undefined;
    if (!Object.prototype.hasOwnProperty.call(parsed, "value")) return undefined;
    return parsed.value as T;
  }

  write(kind: HttpCacheKind, input: HttpCacheKeyInput, value: unknown): void {
    if (!this.enabled) return;
    const key = cacheKey(input);
    const entry = {
      version: CACHE_VERSION,
      key,
      kind,
      storedAt: this.now(),
      value,
    };
    mkdirSync(this.dir, { recursive: true });
    const target = this.entryPath(key);
    const tmp = join(this.dir, `.${key}.${process.pid}.${tmpCounter++}.tmp`);
    try {
      writeFileSync(tmp, JSON.stringify(entry), "utf8");
      renameSync(tmp, target);
    } catch (error) {
      rmSync(tmp, { force: true });
      throw error;
    }
  }
}
