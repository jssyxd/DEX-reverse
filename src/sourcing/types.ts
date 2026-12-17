/**
 * Shared types for the public DEX leaderboard / community address sourcing
 * module. Everything in this module is offline-testable and public-data
 * only: no credentials are ever stored in manifests or configs.
 */
import type { Network } from "../chains";

/** A chain the engine knows, or `unknown` when the source did not say. */
export type SourceNetwork = Network | "unknown";

/**
 * Fields a source row can carry. The canonical names are the defaults and
 * the names accepted in a column mapping.
 */
export const CANONICAL_FIELDS = [
  "address",
  "network",
  "rank",
  "pnlUsd",
  "roiPct",
  "volumeUsd",
  "winRate",
  "tradeCount",
  "label",
  "sourceUrl",
  "observedAt",
] as const;

export type CanonicalField = (typeof CANONICAL_FIELDS)[number];

/**
 * Column (CSV) or dot-path (JSON) mapping for a source. Partial entries
 * fall back to the built-in canonical names and aliases.
 */
export type FieldMapping = Partial<Record<CanonicalField, string>>;

/** ISO-8601 string, unix seconds, or null when the input gave no time. */
export type ObservedAt = string | number | null;

/** Per-source provenance attached to every candidate. */
export interface CandidateEvidence {
  sourceId: string;
  sourceUrl: string;
  verified: boolean;
  confidence: number;
  observedAt: ObservedAt;
}

/**
 * One normalized address observation from one source. A merged candidate
 * (see `merge.ts`) combines several of these keyed by `(network, address)`.
 */
export interface SourceCandidate {
  network: SourceNetwork;
  /** EVM addresses are lowercase; Solana addresses keep their exact base58 case. */
  address: string;
  sourceId: string;
  sourceUrl: string;
  rank?: number;
  pnlUsd?: number;
  roiPct?: number;
  volumeUsd?: number;
  winRate?: number;
  tradeCount?: number;
  label?: string;
  observedAt: ObservedAt;
  raw: unknown;
  /** 0..1; derived from `verified` when a source does not set one. */
  confidence: number;
  verified: boolean;
  evidence: CandidateEvidence;
}

/** A row that could not be normalized; the rest of the file still parses. */
export interface RowError {
  /** 1-based data row (CSV/JSON record index, JSONL physical line number). */
  row: number;
  sourceId: string;
  message: string;
  field?: string;
  raw?: unknown;
}

export interface AdapterResult {
  sourceId: string;
  candidates: SourceCandidate[];
  errors: RowError[];
}

/** A merged, scored candidate keyed by `network:address`. */
export interface MergedCandidate {
  network: SourceNetwork;
  address: string;
  /** `${network}:${address}` - the canonical line written to tier files. */
  canonicalId: string;
  score: number;
  sourceIds: string[];
  sourceCount: number;
  sources: CandidateEvidence[];
  rank?: number;
  pnlUsd?: number;
  roiPct?: number;
  volumeUsd?: number;
  winRate?: number;
  tradeCount?: number;
  label?: string;
  observedAt: ObservedAt;
  confidence: number;
  verified: boolean;
  raw: Array<{ sourceId: string; raw: unknown }>;
}

export type SourceKind = "file" | "json-api" | "html" | "manual";

/** Address family an HTML page is expected to publish. */
export type AddressKind = "evm" | "solana" | "auto";

export type ManifestNetwork = SourceNetwork | "multi";

/** One entry of `config/sourcing-sources.json`. */
export interface SourceManifestEntry {
  id: string;
  platform: string;
  network: ManifestNetwork;
  kind: SourceKind;
  url?: string;
  runnable: boolean;
  requiresEnv: string[];
  fields: string[];
  caveats: string;
  verified: boolean;
  jsonPath?: string;
  addressKind?: AddressKind;
  /** Optional custom JS/Python-style regex source with an optional capture group. */
  addressRegex?: string;
  mapping?: FieldMapping;
  /** Header name -> environment variable name. Never the secret itself. */
  headersEnv?: Record<string, string>;
  timeoutMs?: number;
  confidence?: number;
  method?: "GET" | "POST";
  body?: unknown;
  notes?: string;
}

export interface SourceManifest {
  version: number;
  sources: SourceManifestEntry[];
}

/** `--config` payload applied to `--input` files. */
export interface FileSourceConfig {
  sourceId?: string;
  sourceUrl?: string;
  network?: string;
  verified?: boolean;
  confidence?: number;
  mapping?: FieldMapping;
}

/** Normalization context shared by the file and JSON-API adapters. */
export interface SourceContext {
  sourceId: string;
  sourceUrl: string;
  /** Default network when the row has none; `multi`/undefined means infer. */
  network?: SourceNetwork | "multi";
  verified?: boolean;
  confidence?: number;
  mapping?: FieldMapping;
}

/** Specification for one JSON-API pull (manifest entry or direct test). */
export interface JsonApiSpec {
  sourceId: string;
  url: string;
  sourceUrl?: string;
  network?: SourceNetwork | "multi";
  mapping?: FieldMapping;
  jsonPath?: string;
  method?: "GET" | "POST";
  body?: unknown;
  /** Header name -> environment variable name. Never the secret itself. */
  headersEnv?: Record<string, string>;
  timeoutMs?: number;
  verified?: boolean;
  confidence?: number;
}

export interface JsonApiDeps {
  fetch?: typeof fetch;
  env?: Record<string, string | undefined>;
}

/** Specification for one HTML leaderboard pull (manifest entry or direct test). */
export interface HtmlSpec {
  sourceId: string;
  url: string;
  sourceUrl?: string;
  network?: SourceNetwork | "multi";
  addressKind?: AddressKind;
  addressRegex?: string;
  /** Header name -> environment variable name. Never the secret itself. */
  headersEnv?: Record<string, string>;
  timeoutMs?: number;
  verified?: boolean;
  confidence?: number;
}

export type HtmlDeps = JsonApiDeps;

export interface CandidateFilter {
  networks?: SourceNetwork[];
  minScore?: number;
  minPnlUsd?: number;
  minVolumeUsd?: number;
  minTrades?: number;
  requireVerified?: boolean;
}

export const TIER_NAMES = ["tier-10", "tier-100", "tier-1000", "tier-2000"] as const;
export type TierName = (typeof TIER_NAMES)[number];
export const TIER_LIMITS: Record<TierName, number> = {
  "tier-10": 10,
  "tier-100": 100,
  "tier-1000": 1000,
  "tier-2000": 2000,
};
export type TierSelection = Record<TierName, string[]>;

export interface SourceError {
  sourceId: string;
  message: string;
}

/** One row of the report's source inventory (input or manifest entry). */
export interface SourceSummary {
  sourceId: string;
  kind: SourceKind;
  platform?: string;
  input?: string;
  url?: string;
  network?: string;
  verified: boolean;
  confidence: number;
  runnable?: boolean;
  requiresEnv?: string[];
  caveats?: string;
  candidateCount: number;
  errorCount: number;
  error?: string;
}

export interface SourcingSummary {
  version: 1;
  inputs: string[];
  manifest: string | null;
  filters: {
    networks: string[] | null;
    minScore: number | null;
    minPnlUsd: number | null;
    minVolumeUsd: number | null;
    minTrades: number | null;
    requireVerified: boolean;
  };
  counts: {
    candidatesFromSources: number;
    mergedCandidates: number;
    selectedCandidates: number;
    rowErrors: number;
    sourceErrors: number;
  };
  tiers: Record<TierName, number>;
  sources: SourceSummary[];
  rowErrors: RowError[];
  sourceErrors: SourceError[];
}
