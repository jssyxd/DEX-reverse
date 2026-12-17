/**
 * Pure normalization helpers shared by every sourcing adapter:
 * network aliases, address validation, typed number/date parsing, and
 * record -> `SourceCandidate`.
 */
import { isNetwork, type Network } from "../chains";
import { isRecord } from "./guards";
import {
  CANONICAL_FIELDS,
  type AdapterResult,
  type CanonicalField,
  type CandidateEvidence,
  type FieldMapping,
  type ObservedAt,
  type RowError,
  type SourceCandidate,
  type SourceContext,
  type SourceNetwork,
} from "./types";

export const HEX_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
/** Base58 without the ambiguous glyphs 0, O, I, l; same window as src/domain/ids.ts. */
const BASE58 = "[1-9A-HJ-NP-Za-km-z]";
export const SOLANA_ADDRESS = new RegExp(`^${BASE58}{32,44}$`);

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_VALUES: Record<string, number> = Object.fromEntries(
  [...BASE58_ALPHABET].map((char, index) => [char, index]),
);

/** Number of bytes a base58 string decodes to; -1 on invalid input. */
export function base58DecodedLength(raw: string): number {
  if (raw === "") return -1;
  let leadingZeros = 0;
  while (leadingZeros < raw.length && raw[leadingZeros] === "1") leadingZeros += 1;
  let value = 0n;
  for (const char of raw) {
    const digit = BASE58_VALUES[char];
    if (digit === undefined) return -1;
    value = value * 58n + BigInt(digit);
  }
  let bytes = 0;
  while (value > 0n) {
    bytes += 1;
    value >>= 8n;
  }
  return bytes + leadingZeros;
}

/**
 * Strict Solana public key: base58 that decodes to exactly 32 bytes.
 * Rejects truncated/display-shortened strings and long base58-looking noise.
 */
export function isStrictSolanaAddress(raw: string): boolean {
  return SOLANA_ADDRESS.test(raw) && base58DecodedLength(raw) === 32;
}

function networkKey(raw: string): string {
  return raw.trim().toLowerCase().replace(/[\s_-]+/g, " ");
}

const NETWORK_ALIASES: Record<string, Network> = {
  eth: "eth",
  ethereum: "eth",
  mainnet: "eth",
  "ethereum mainnet": "eth",
  bsc: "bsc",
  bnb: "bsc",
  "bnb chain": "bsc",
  "binance smart chain": "bsc",
  bep20: "bsc",
  base: "base",
  "base mainnet": "base",
  arbitrum: "arbitrum",
  "arbitrum one": "arbitrum",
  arb: "arbitrum",
  polygon: "polygon_pos",
  "polygon pos": "polygon_pos",
  matic: "polygon_pos",
  optimism: "optimism",
  op: "optimism",
  "op mainnet": "optimism",
  avax: "avax",
  avalanche: "avax",
  "avalanche c chain": "avax",
  zksync: "zksync",
  "zksync era": "zksync",
  scroll: "scroll",
  linea: "linea",
  celo: "celo",
  solana: "solana",
  sol: "solana",
  "solana mainnet": "solana",
};

/**
 * Map a source's network spelling to the engine's `Network` union.
 * Returns null for unrecognized spellings; callers map that conservatively
 * to `"unknown"` instead of guessing a chain.
 */
export function normalizeNetwork(raw: string): Network | null {
  const key = networkKey(raw);
  if (key === "") return null;
  if (isNetwork(key)) return key;
  return NETWORK_ALIASES[key] ?? null;
}

/**
 * Canonical address for a known network: EVM lowercased, Solana exact.
 * Returns null when the address format does not match the network.
 */
export function canonicalAddress(raw: string, network: Network): string | null {
  const trimmed = raw.trim();
  if (network === "solana") {
    return SOLANA_ADDRESS.test(trimmed) ? trimmed : null;
  }
  return HEX_ADDRESS.test(trimmed) ? trimmed.toLowerCase() : null;
}

/** Read a dot path from a JSON-ish value. Numeric segments index arrays. */
export function getDotPath(value: unknown, path: string): unknown {
  if (path === "") return undefined;
  let current: unknown = value;
  for (const segment of path.split(".")) {
    if (current === null || typeof current !== "object") return undefined;
    if (Array.isArray(current)) {
      if (!/^\d+$/.test(segment)) return undefined;
      const index = Number(segment);
      if (index >= current.length) return undefined;
      current = current[index];
    } else {
      const record = current as Record<string, unknown>;
      if (!Object.prototype.hasOwnProperty.call(record, segment)) return undefined;
      current = record[segment];
    }
  }
  return current;
}

// ---------------------------------------------------------------------------
// Field mapping
// ---------------------------------------------------------------------------

/**
 * Default aliases tried (in order) when no explicit mapping is configured.
 * Canonical names come first. Explicit mappings use exactly the configured
 * column name or dot path and never fall back to aliases.
 */
const FIELD_ALIASES: Record<CanonicalField, readonly string[]> = {
  address: ["address", "wallet", "wallet_address", "walletAddress", "account", "addr"],
  network: ["network", "chain", "blockchain"],
  rank: ["rank", "position", "leaderboard_rank"],
  pnlUsd: ["pnlUsd", "pnl_usd", "pnl", "profit_usd", "profit", "realized_pnl_usd"],
  roiPct: ["roiPct", "roi_pct", "roi", "roi_percent"],
  volumeUsd: ["volumeUsd", "volume_usd", "volume", "trading_volume_usd"],
  winRate: ["winRate", "win_rate", "winrate"],
  tradeCount: ["tradeCount", "trade_count", "trades", "tx_count"],
  label: ["label", "name", "tags"],
  sourceUrl: ["sourceUrl", "source_url", "url"],
  observedAt: ["observedAt", "observed_at", "timestamp", "time", "snapshot_at", "as_of"],
};

export class MappingError extends Error {}

interface ResolvedField {
  path: string;
  aliases: readonly string[];
  auto: boolean;
}

export type ResolvedMapping = Record<CanonicalField, ResolvedField>;

/** Validate a partial mapping and merge it with the built-in aliases. */
export function resolveMapping(mapping?: FieldMapping): ResolvedMapping {
  if (mapping !== undefined && (!isRecord(mapping) || Array.isArray(mapping))) {
    throw new MappingError("mapping must be an object");
  }
  const resolved = {} as ResolvedMapping;
  for (const field of CANONICAL_FIELDS) {
    const explicit = mapping?.[field];
    if (explicit !== undefined) {
      if (typeof explicit !== "string" || explicit.trim() === "") {
        throw new MappingError(`mapping.${field} must be a non-empty string`);
      }
      resolved[field] = { path: explicit.trim(), aliases: [], auto: false };
    } else {
      const aliases = FIELD_ALIASES[field];
      resolved[field] = { path: aliases[0]!, aliases, auto: true };
    }
  }
  return resolved;
}

/** Reject unknown mapping keys at runtime (e.g. from JSON config files). */
export function assertMappingKeys(value: unknown, label: string): void {
  if (value === undefined) return;
  if (!isRecord(value) || Array.isArray(value)) {
    throw new MappingError(`${label} mapping must be an object`);
  }
  for (const key of Object.keys(value)) {
    if (!(CANONICAL_FIELDS as readonly string[]).includes(key)) {
      throw new MappingError(`${label} mapping has unknown field "${key}"`);
    }
  }
}

function normalizedKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function lookupField(row: Record<string, unknown>, field: ResolvedField): unknown {
  if (field.auto) {
    for (const alias of field.aliases) {
      if (Object.prototype.hasOwnProperty.call(row, alias)) return row[alias];
    }
    const byNormalized = new Map<string, string>();
    for (const key of Object.keys(row)) {
      const norm = normalizedKey(key);
      if (norm !== "" && !byNormalized.has(norm)) byNormalized.set(norm, key);
    }
    for (const alias of field.aliases) {
      const key = byNormalized.get(normalizedKey(alias));
      if (key !== undefined) return row[key];
    }
    return undefined;
  }
  if (Object.prototype.hasOwnProperty.call(row, field.path)) return row[field.path];
  return getDotPath(row, field.path);
}

// ---------------------------------------------------------------------------
// Scalar parsing
// ---------------------------------------------------------------------------

export type NumericParse =
  | { kind: "missing" }
  | { kind: "value"; value: number; percent: boolean }
  | { kind: "invalid" };

/**
 * Parse a loose numeric cell: numbers, numeric strings, thousands commas,
 * currency `$`, accounting parentheses, trailing `%`, and K/M/B/T suffixes.
 */
export function parseNumericValue(raw: unknown): NumericParse {
  if (raw === undefined || raw === null) return { kind: "missing" };
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? { kind: "value", value: raw, percent: false } : { kind: "invalid" };
  }
  if (typeof raw !== "string") return { kind: "invalid" };
  let text = raw.trim();
  if (text === "") return { kind: "missing" };
  let negative = false;
  if (text.startsWith("(") && text.endsWith(")")) {
    negative = true;
    text = text.slice(1, -1).trim();
  }
  let percent = false;
  if (text.endsWith("%")) {
    percent = true;
    text = text.slice(0, -1).trim();
  }
  text = text.replace(/[$,\s_]/g, "");
  let multiplier = 1;
  const suffixMatch = /([kKmMbBtT])$/.exec(text);
  if (suffixMatch !== null) {
    const suffix = suffixMatch[1]!.toLowerCase();
    multiplier =
      suffix === "k" ? 1e3 : suffix === "m" ? 1e6 : suffix === "b" ? 1e9 : 1e12;
    text = text.slice(0, -1);
  }
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) {
    return { kind: "invalid" };
  }
  let value = Number(text) * multiplier;
  if (!Number.isFinite(value)) return { kind: "invalid" };
  if (negative) value = -value;
  if (value === 0) value = 0; // normalize -0
  return { kind: "value", value, percent };
}

/**
 * Parse an optional observedAt: ISO-8601 -> canonical ISO string, numeric
 * unix seconds -> number, numeric milliseconds (>= 1e12) -> ISO string.
 * Never reads the clock, so output is deterministic.
 */
export function parseObservedAt(raw: unknown): { present: false } | { present: true; value: ObservedAt; error?: string } {
  if (raw === undefined || raw === null) return { present: false };
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) return { present: true, value: null, error: "must be a finite unix timestamp" };
    if (raw >= 1e12 && raw <= 8.64e15) return { present: true, value: new Date(raw).toISOString() };
    return { present: true, value: raw };
  }
  if (typeof raw !== "string") return { present: true, value: null, error: "must be an ISO string or unix seconds" };
  const text = raw.trim();
  if (text === "") return { present: false };
  if (/^[+-]?\d+(?:\.\d+)?$/.test(text)) {
    const numeric = Number(text);
    if (!Number.isFinite(numeric)) return { present: true, value: null, error: "must be a finite unix timestamp" };
    if (numeric >= 1e12 && numeric <= 8.64e15) return { present: true, value: new Date(numeric).toISOString() };
    return { present: true, value: numeric };
  }
  const ms = Date.parse(text);
  if (Number.isNaN(ms)) return { present: true, value: null, error: "must be an ISO string or unix seconds" };
  return { present: true, value: new Date(ms).toISOString() };
}

export function observedAtEpoch(value: ObservedAt): number | null {
  if (value === null) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms / 1000;
}

export function defaultConfidence(verified: boolean): number {
  return verified ? 0.8 : 0.5;
}

class FieldError extends Error {
  readonly field: string;
  constructor(field: string, message: string) {
    super(message);
    this.field = field;
  }
}

interface MetricOptions {
  integer?: boolean;
  min?: number;
  winRate?: boolean;
}

function readNumber(
  row: Record<string, unknown>,
  mapping: ResolvedField,
  field: CanonicalField,
  options: MetricOptions = {},
): number | undefined {
  const parsed = parseNumericValue(lookupField(row, mapping));
  if (parsed.kind === "missing") return undefined;
  if (parsed.kind === "invalid") {
    throw new FieldError(field, `${field} is not a valid number`);
  }
  let value = parsed.value;
  if (options.winRate) {
    if (parsed.percent || value > 1) value = value / 100;
    if (value < 0 || value > 1) {
      throw new FieldError(field, `winRate must be between 0 and 1 (or 0-100%)`);
    }
    return value;
  }
  if (options.integer && !Number.isInteger(value)) {
    throw new FieldError(field, `${field} must be an integer`);
  }
  if (options.min !== undefined && value < options.min) {
    throw new FieldError(field, `${field} must be >= ${options.min}`);
  }
  if (value === 0) value = 0;
  return value;
}

function readLabel(row: Record<string, unknown>, mapping: ResolvedField): string | undefined {
  const raw = lookupField(row, mapping);
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed === "" ? undefined : trimmed;
  }
  if (typeof raw === "number" || typeof raw === "boolean") {
    return String(raw);
  }
  throw new FieldError("label", "label must be a string");
}

function readSourceUrl(
  row: Record<string, unknown>,
  mapping: ResolvedField,
  fallback: string,
): string {
  const raw = lookupField(row, mapping);
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw !== "string") throw new FieldError("sourceUrl", "sourceUrl must be a string");
  const trimmed = raw.trim();
  if (trimmed === "") return fallback;
  return trimmed;
}

function readObservedAt(row: Record<string, unknown>, mapping: ResolvedField): ObservedAt {
  const parsed = parseObservedAt(lookupField(row, mapping));
  if (!parsed.present) return null;
  if (parsed.error !== undefined) throw new FieldError("observedAt", `observedAt ${parsed.error}`);
  return parsed.value;
}

function resolveAddressAndNetwork(
  rawAddress: unknown,
  rawNetwork: unknown,
  defaultNetwork: SourceNetwork | "multi" | undefined,
): { network: SourceNetwork; address: string } {
  if (rawAddress === undefined || rawAddress === null) {
    throw new FieldError("address", "missing address");
  }
  if (typeof rawAddress !== "string") {
    throw new FieldError("address", "address must be a string");
  }
  const addressText = rawAddress.trim();
  if (addressText === "") throw new FieldError("address", "missing address");

  let explicit: Network | null = null;
  let unrecognized = false;
  if (rawNetwork !== undefined && rawNetwork !== null) {
    if (typeof rawNetwork !== "string") {
      throw new FieldError("network", "network must be a string");
    }
    const networkText = rawNetwork.trim();
    if (networkText !== "") {
      if (networkKey(networkText) === "unknown") {
        unrecognized = true;
      } else {
        explicit = normalizeNetwork(networkText);
        if (explicit === null) unrecognized = true;
      }
    }
  }

  if (explicit === null && !unrecognized && defaultNetwork !== undefined && defaultNetwork !== "multi") {
    if (defaultNetwork !== "unknown") explicit = defaultNetwork;
  }

  if (explicit !== null) {
    const address = canonicalAddress(addressText, explicit);
    if (address === null) {
      throw new FieldError("address", `invalid address for ${explicit}: ${addressText}`);
    }
    return { network: explicit, address };
  }

  if (unrecognized) {
    if (HEX_ADDRESS.test(addressText)) return { network: "unknown", address: addressText.toLowerCase() };
    if (SOLANA_ADDRESS.test(addressText)) return { network: "unknown", address: addressText };
    throw new FieldError("address", `invalid address: ${addressText}`);
  }

  // No recognized network was supplied. EVM addresses are shared across
  // chains, so they stay `unknown`; a valid base58 key can only be Solana.
  if (HEX_ADDRESS.test(addressText)) return { network: "unknown", address: addressText.toLowerCase() };
  if (SOLANA_ADDRESS.test(addressText)) return { network: "solana", address: addressText };
  throw new FieldError("address", `invalid address: ${addressText}`);
}

export interface NormalizeResult {
  candidate?: SourceCandidate;
  error?: RowError;
}

/**
 * Normalize one source row into a `SourceCandidate`. Never throws for a
 * malformed row: the failure is returned as a `RowError`.
 */
export function normalizeRecord(
  raw: unknown,
  context: SourceContext,
  rowNumber: number,
  mapping: ResolvedMapping = resolveMapping(context.mapping),
): NormalizeResult {
  if (!isRecord(raw)) {
    return {
      error: {
        row: rowNumber,
        sourceId: context.sourceId,
        message: "record is not an object",
        raw,
      },
    };
  }

  try {
    const networkRaw = lookupField(raw, mapping.network);
    const { network, address } = resolveAddressAndNetwork(
      lookupField(raw, mapping.address),
      networkRaw,
      context.network,
    );

    const rank = readNumber(raw, mapping.rank, "rank", { integer: true, min: 1 });
    const pnlUsd = readNumber(raw, mapping.pnlUsd, "pnlUsd");
    const roiPct = readNumber(raw, mapping.roiPct, "roiPct");
    const volumeUsd = readNumber(raw, mapping.volumeUsd, "volumeUsd", { min: 0 });
    const winRate = readNumber(raw, mapping.winRate, "winRate", { winRate: true });
    const tradeCount = readNumber(raw, mapping.tradeCount, "tradeCount", {
      integer: true,
      min: 0,
    });
    const label = readLabel(raw, mapping.label);
    const sourceUrl = readSourceUrl(raw, mapping.sourceUrl, context.sourceUrl);
    const observedAt = readObservedAt(raw, mapping.observedAt);
    const verified = context.verified ?? false;
    const rawConfidence = context.confidence ?? defaultConfidence(verified);
    const confidence = Number.isFinite(rawConfidence)
      ? Math.min(1, Math.max(0, rawConfidence))
      : 0;

    const evidence: CandidateEvidence = {
      sourceId: context.sourceId,
      sourceUrl,
      verified,
      confidence,
      observedAt,
    };

    const candidate: SourceCandidate = {
      network,
      address,
      sourceId: context.sourceId,
      sourceUrl,
      ...(rank !== undefined ? { rank } : {}),
      ...(pnlUsd !== undefined ? { pnlUsd } : {}),
      ...(roiPct !== undefined ? { roiPct } : {}),
      ...(volumeUsd !== undefined ? { volumeUsd } : {}),
      ...(winRate !== undefined ? { winRate } : {}),
      ...(tradeCount !== undefined ? { tradeCount } : {}),
      ...(label !== undefined ? { label } : {}),
      observedAt,
      raw,
      confidence,
      verified,
      evidence,
    };

    return { candidate };
  } catch (error) {
    if (error instanceof FieldError) {
      const rowError: RowError = {
        row: rowNumber,
        sourceId: context.sourceId,
        message: error.message,
        field: error.field,
        raw,
      };
      return { error: rowError };
    }
    throw error;
  }
}

/** Group normalize results into an `AdapterResult`. */
export function collectRows(
  rows: Array<{ raw: unknown; row: number }>,
  context: SourceContext,
  mapping: ResolvedMapping = resolveMapping(context.mapping),
): AdapterResult {
  const candidates: SourceCandidate[] = [];
  const errors: RowError[] = [];
  for (const entry of rows) {
    const result = normalizeRecord(entry.raw, context, entry.row, mapping);
    if (result.candidate !== undefined) candidates.push(result.candidate);
    if (result.error !== undefined) errors.push(result.error);
  }
  return { sourceId: context.sourceId, candidates, errors };
}
