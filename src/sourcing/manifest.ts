/**
 * Manifest (`config/sourcing-sources.json`) and `--config` parsing.
 * Validates the public-source catalog and the per-input file mapping.
 */
import { readFileSync } from "node:fs";
import { isRecord } from "./guards";
import { assertMappingKeys, MappingError, normalizeNetwork, resolveMapping } from "./normalize";
import type {
  AddressKind,
  FieldMapping,
  FileSourceConfig,
  HtmlTableConfig,
  HtmlTableField,
  JsonApiPagination,
  ManifestNetwork,
  SourceKind,
  SourceManifest,
  SourceManifestEntry,
} from "./types";
import {
  HTML_TABLE_FIELDS,
  JSON_API_PAGINATION_MAX_PAGES,
} from "./types";

export class ManifestError extends Error {}
export class ConfigError extends Error {}

const KINDS: readonly SourceKind[] = ["file", "json-api", "html", "manual"];
const ADDRESS_KINDS: readonly AddressKind[] = ["evm", "solana", "auto"];

function requireString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ManifestError(`${label} must be a non-empty string`);
  }
  return value.trim();
}

function optionalString(value: unknown, label: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.trim() === "") {
    throw new ManifestError(`${label} must be a non-empty string when present`);
  }
  return value.trim();
}

function requireBoolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new ManifestError(`${label} must be a boolean`);
  return value;
}

function requireStringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new ManifestError(`${label} must be an array of strings`);
  return value.map((item, index) => {
    if (typeof item !== "string" || item.trim() === "") {
      throw new ManifestError(`${label}[${index}] must be a non-empty string`);
    }
    return item.trim();
  });
}

function parseManifestNetwork(value: unknown, label: string): ManifestNetwork {
  const raw = requireString(value, label);
  const lower = raw.toLowerCase();
  if (lower === "multi") return "multi";
  if (lower === "unknown") return "unknown";
  const normalized = normalizeNetwork(raw);
  if (normalized === null) throw new ManifestError(`${label} has unknown network "${raw}"`);
  return normalized;
}

function parseManifestMapping(value: unknown, label: string): FieldMapping | undefined {
  if (value === undefined) return undefined;
  assertMappingKeys(value, label);
  const mapping = value as FieldMapping;
  try {
    resolveMapping(mapping);
  } catch (error) {
    if (error instanceof MappingError) throw new ManifestError(`${label}: ${error.message}`);
    throw error;
  }
  return { ...mapping };
}

function parseHeadersEnv(value: unknown, label: string): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new ManifestError(`${label} must be an object of header -> env var name`);
  const result: Record<string, string> = {};
  for (const [header, envName] of Object.entries(value)) {
    if (header.trim() === "") throw new ManifestError(`${label} has an empty header name`);
    if (typeof envName !== "string" || envName.trim() === "") {
      throw new ManifestError(`${label}.${header} must be an environment variable name`);
    }
    result[header.trim()] = envName.trim();
  }
  return result;
}

function parseHtmlTableConfig(value: unknown, label: string): HtmlTableConfig | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || Array.isArray(value)) {
    throw new ManifestError(`${label} must be an object mapping canonical fields to header names or column indexes`);
  }
  const allowed = new Set<string>(HTML_TABLE_FIELDS);
  const result: HtmlTableConfig = {};
  for (const [field, raw] of Object.entries(value)) {
    if (!allowed.has(field)) {
      throw new ManifestError(`${label} has unknown field "${field}"`);
    }
    if (typeof raw === "number") {
      if (!Number.isInteger(raw) || raw < 0) {
        throw new ManifestError(`${label}.${field} column index must be a non-negative integer`);
      }
      result[field as HtmlTableField] = raw;
    } else if (typeof raw === "string") {
      if (raw.trim() === "") {
        throw new ManifestError(`${label}.${field} header name must be a non-empty string`);
      }
      result[field as HtmlTableField] = raw.trim();
    } else {
      throw new ManifestError(`${label}.${field} must be a header name or column index`);
    }
  }
  if (result.address === undefined) {
    throw new ManifestError(`${label}.address is required for table extraction`);
  }
  return result;
}

function parsePagination(value: unknown, label: string): JsonApiPagination | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || Array.isArray(value)) {
    throw new ManifestError(`${label} must be an object`);
  }
  const allowed = new Set([
    "pageParam",
    "start",
    "pageSizeParam",
    "pageSize",
    "maxPages",
    "hasMorePath",
  ]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new ManifestError(`${label} has unknown field "${key}"`);
  }
  const pageParam = requireString(value.pageParam, `${label}.pageParam`);
  const result: JsonApiPagination = { pageParam };
  if (value.start !== undefined) {
    if (!Number.isInteger(value.start) || (value.start as number) < 0) {
      throw new ManifestError(`${label}.start must be a non-negative integer`);
    }
    result.start = value.start as number;
  }
  if (value.pageSizeParam !== undefined) {
    result.pageSizeParam = optionalString(value.pageSizeParam, `${label}.pageSizeParam`);
  }
  if (value.pageSize !== undefined) {
    if (!Number.isInteger(value.pageSize) || (value.pageSize as number) <= 0) {
      throw new ManifestError(`${label}.pageSize must be a positive integer`);
    }
    result.pageSize = value.pageSize as number;
  }
  if (value.maxPages !== undefined) {
    if (
      !Number.isInteger(value.maxPages) ||
      (value.maxPages as number) < 1 ||
      (value.maxPages as number) > JSON_API_PAGINATION_MAX_PAGES
    ) {
      throw new ManifestError(
        `${label}.maxPages must be an integer between 1 and ${JSON_API_PAGINATION_MAX_PAGES}`,
      );
    }
    result.maxPages = value.maxPages as number;
  }
  if (value.hasMorePath !== undefined) {
    result.hasMorePath = optionalString(value.hasMorePath, `${label}.hasMorePath`);
  }
  return result;
}

function parseEntry(raw: unknown, index: number): SourceManifestEntry {
  const prefix = `sources[${index}]`;
  if (!isRecord(raw)) throw new ManifestError(`${prefix} must be an object`);

  const id = requireString(raw.id, `${prefix}.id`);
  const platform = requireString(raw.platform, `${prefix}.platform`);
  const network = parseManifestNetwork(raw.network, `${prefix}.network`);
  if (typeof raw.kind !== "string" || !KINDS.includes(raw.kind as SourceKind)) {
    throw new ManifestError(`${prefix}.kind must be one of ${KINDS.join(", ")}`);
  }
  const kind = raw.kind as SourceKind;
  const url = optionalString(raw.url, `${prefix}.url`);
  const runnable = requireBoolean(raw.runnable, `${prefix}.runnable`);
  const requiresEnv = requireStringArray(raw.requiresEnv, `${prefix}.requiresEnv`);
  const fields = requireStringArray(raw.fields, `${prefix}.fields`);
  const caveats = requireString(raw.caveats, `${prefix}.caveats`);
  const verified = requireBoolean(raw.verified, `${prefix}.verified`);
  const jsonPath = optionalString(raw.jsonPath, `${prefix}.jsonPath`);
  const mapping = parseManifestMapping(raw.mapping, `${prefix}.mapping`);
  const headersEnv = parseHeadersEnv(raw.headersEnv, `${prefix}.headersEnv`);
  const table = parseHtmlTableConfig(raw.table, `${prefix}.table`);
  const pagination = parsePagination(raw.pagination, `${prefix}.pagination`);
  const notes = optionalString(raw.notes, `${prefix}.notes`);
  let addressKind: AddressKind | undefined;
  if (raw.addressKind !== undefined) {
    if (
      typeof raw.addressKind !== "string" ||
      !ADDRESS_KINDS.includes(raw.addressKind as AddressKind)
    ) {
      throw new ManifestError(`${prefix}.addressKind must be one of ${ADDRESS_KINDS.join(", ")}`);
    }
    addressKind = raw.addressKind as AddressKind;
  }
  const addressRegex = optionalString(raw.addressRegex, `${prefix}.addressRegex`);
  if (addressRegex !== undefined) {
    try {
      new RegExp(addressRegex);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new ManifestError(`${prefix}.addressRegex is not a valid regular expression: ${message}`);
    }
  }

  let timeoutMs: number | undefined;
  if (raw.timeoutMs !== undefined) {
    if (typeof raw.timeoutMs !== "number" || !Number.isFinite(raw.timeoutMs) || raw.timeoutMs <= 0) {
      throw new ManifestError(`${prefix}.timeoutMs must be a positive number`);
    }
    timeoutMs = raw.timeoutMs;
  }

  let confidence: number | undefined;
  if (raw.confidence !== undefined) {
    if (
      typeof raw.confidence !== "number" ||
      !Number.isFinite(raw.confidence) ||
      raw.confidence < 0 ||
      raw.confidence > 1
    ) {
      throw new ManifestError(`${prefix}.confidence must be between 0 and 1`);
    }
    confidence = raw.confidence;
  }

  let method: "GET" | "POST" | undefined;
  if (raw.method !== undefined) {
    if (raw.method !== "GET" && raw.method !== "POST") {
      throw new ManifestError(`${prefix}.method must be GET or POST`);
    }
    method = raw.method;
  }

  if (raw.body !== undefined && method !== "POST") {
    throw new ManifestError(`${prefix}.body requires method POST`);
  }
  if (kind === "json-api" && runnable) {
    if (url === undefined) throw new ManifestError(`${prefix}.url is required for runnable json-api`);
  }
  if (kind === "html" && runnable) {
    if (url === undefined) throw new ManifestError(`${prefix}.url is required for runnable html`);
  }
  if (
    (kind === "json-api" || kind === "html") &&
    requiresEnv.length > 0 &&
    headersEnv === undefined
  ) {
    throw new ManifestError(
      `${prefix}.headersEnv is required when requiresEnv is non-empty for a ${kind}`,
    );
  }
  if (pagination !== undefined && kind !== "json-api") {
    throw new ManifestError(`${prefix}.pagination is only supported for json-api sources`);
  }
  if (table !== undefined && kind !== "html") {
    throw new ManifestError(`${prefix}.table is only supported for html sources`);
  }
  if (kind === "html" && addressKind !== undefined) {
    if (network === "solana" && addressKind === "evm") {
      throw new ManifestError(
        `${prefix}.addressKind "evm" is incompatible with network "solana"`,
      );
    }
    if (
      network !== "solana" &&
      network !== "multi" &&
      network !== "unknown" &&
      addressKind === "solana"
    ) {
      throw new ManifestError(
        `${prefix}.addressKind "solana" is incompatible with network "${network}"`,
      );
    }
  }
  if (runnable && kind !== "json-api" && kind !== "html") {
    throw new ManifestError(
      `${prefix}.runnable is only supported for json-api and html sources; local files use --input`,
    );
  }

  const entry: SourceManifestEntry = {
    id,
    platform,
    network,
    kind,
    runnable,
    requiresEnv,
    fields,
    caveats,
    verified,
  };
  if (url !== undefined) entry.url = url;
  if (jsonPath !== undefined) entry.jsonPath = jsonPath;
  if (addressKind !== undefined) entry.addressKind = addressKind;
  if (addressRegex !== undefined) entry.addressRegex = addressRegex;
  if (mapping !== undefined) entry.mapping = mapping;
  if (headersEnv !== undefined) entry.headersEnv = headersEnv;
  if (timeoutMs !== undefined) entry.timeoutMs = timeoutMs;
  if (confidence !== undefined) entry.confidence = confidence;
  if (method !== undefined) entry.method = method;
  if (raw.body !== undefined) entry.body = raw.body;
  if (pagination !== undefined) entry.pagination = pagination;
  if (table !== undefined) entry.table = table;
  if (notes !== undefined) entry.notes = notes;
  return entry;
}

/** Pure manifest validation. Accepts `{ version, sources }` or a bare array. */
export function parseManifest(value: unknown): SourceManifest {
  let version = 1;
  let rawSources: unknown;
  if (Array.isArray(value)) {
    rawSources = value;
  } else if (isRecord(value)) {
    if (value.version !== undefined) {
      if (!Number.isInteger(value.version) || (value.version as number) < 1) {
        throw new ManifestError("manifest version must be a positive integer");
      }
      version = value.version as number;
    }
    rawSources = value.sources;
  } else {
    throw new ManifestError("manifest must be an object with a sources array");
  }
  if (!Array.isArray(rawSources)) {
    throw new ManifestError("manifest sources must be an array");
  }
  const sources: SourceManifestEntry[] = [];
  const ids = new Set<string>();
  rawSources.forEach((raw, index) => {
    const entry = parseEntry(raw, index);
    if (ids.has(entry.id)) throw new ManifestError(`duplicate source id "${entry.id}"`);
    ids.add(entry.id);
    sources.push(entry);
  });
  return { version, sources };
}

export function loadManifest(path: string): SourceManifest {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ManifestError(`cannot read manifest ${path}: ${message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ManifestError(`invalid manifest JSON in ${path}: ${message}`);
  }
  return parseManifest(parsed);
}

/** Validate a `--config` JSON file payload for `--input` files. */
export function parseFileSourceConfig(value: unknown): FileSourceConfig {
  if (!isRecord(value) || Array.isArray(value)) {
    throw new ConfigError("config must be a JSON object");
  }
  const allowed: Record<string, true> = {
    sourceId: true,
    sourceUrl: true,
    network: true,
    verified: true,
    confidence: true,
    mapping: true,
  };
  for (const key of Object.keys(value)) {
    if (allowed[key] !== true) throw new ConfigError(`config has unknown field "${key}"`);
  }
  const config: FileSourceConfig = {};
  if (value.sourceId !== undefined) {
    if (typeof value.sourceId !== "string" || value.sourceId.trim() === "") {
      throw new ConfigError("config.sourceId must be a non-empty string");
    }
    config.sourceId = value.sourceId.trim();
  }
  if (value.sourceUrl !== undefined) {
    if (typeof value.sourceUrl !== "string" || value.sourceUrl.trim() === "") {
      throw new ConfigError("config.sourceUrl must be a non-empty string");
    }
    config.sourceUrl = value.sourceUrl.trim();
  }
  if (value.network !== undefined) {
    if (typeof value.network !== "string" || value.network.trim() === "") {
      throw new ConfigError("config.network must be a non-empty string");
    }
    const raw = value.network.trim();
    const lower = raw.toLowerCase();
    if (lower === "multi" || lower === "unknown") {
      config.network = lower;
    } else {
      const normalized = normalizeNetwork(raw);
      if (normalized === null) throw new ConfigError(`config.network has unknown network "${raw}"`);
      config.network = normalized;
    }
  }
  if (value.verified !== undefined) {
    if (typeof value.verified !== "boolean") {
      throw new ConfigError("config.verified must be a boolean");
    }
    config.verified = value.verified;
  }
  if (value.confidence !== undefined) {
    if (
      typeof value.confidence !== "number" ||
      !Number.isFinite(value.confidence) ||
      value.confidence < 0 ||
      value.confidence > 1
    ) {
      throw new ConfigError("config.confidence must be between 0 and 1");
    }
    config.confidence = value.confidence;
  }
  if (value.mapping !== undefined) {
    assertMappingKeys(value.mapping, "config");
    const mapping = value.mapping as FieldMapping;
    try {
      resolveMapping(mapping);
    } catch (error) {
      if (error instanceof MappingError) throw new ConfigError(error.message);
      throw error;
    }
    config.mapping = { ...mapping };
  }
  return config;
}

export function loadFileSourceConfig(path: string): FileSourceConfig {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ConfigError(`cannot read config ${path}: ${message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ConfigError(`invalid config JSON in ${path}: ${message}`);
  }
  return parseFileSourceConfig(parsed);
}
