/**
 * Generic HTML leaderboard adapter driven by a manifest entry. The pure
 * extractor is separate from HTTP so tests never touch the network.
 *
 * Extraction is deliberately conservative:
 * - page noise (script/style/head/noscript/template/svg/comments/base64 data
 *   URIs) is stripped first so JS bundles and inline assets cannot contribute
 *   base58/hex look-alikes;
 * - EVM addresses must be `0x` + 40 hex with non-alphanumeric boundaries;
 * - Solana addresses must be base58 with non-alphanumeric boundaries and decode
 *   to exactly 32 bytes;
 * - truncated display addresses (`0x53D...AbB`, `GZetT…1J2vq`) never match and
 *   are never expanded;
 * - when the manifest/config supplies `table`, simple SSR `<table>` rows are
 *   read cell-by-cell (header names or column indexes) and metrics are parsed
 *   with the shared typed normalizers; otherwise unique addresses are kept in
 *   first-seen order with rank equal to that 1-based order.
 */
import {
  defaultConfidence,
  HEX_ADDRESS,
  isStrictSolanaAddress,
  normalizeNetwork,
  normalizeRecord,
} from "./normalize";
import { HttpCache, type HttpCacheKeyInput } from "./http-cache";
import {
  HTML_TABLE_FIELDS,
  type AdapterResult,
  type AddressKind,
  type HtmlDeps,
  type HtmlSpec,
  type HtmlTableConfig,
  type HtmlTableField,
  type ManifestNetwork,
  type RowError,
  type SourceCandidate,
  type SourceContext,
  type SourceNetwork,
} from "./types";

export class HtmlError extends Error {}

const DEFAULT_TIMEOUT_MS = 15_000;

const EVM_PATTERN = "0x[0-9a-fA-F]{40}";
const SOLANA_PATTERN = "[1-9A-HJ-NP-Za-km-z]{32,44}";
const EVM_GLOBAL = new RegExp(`(?<![A-Za-z0-9_])${EVM_PATTERN}(?![A-Za-z0-9_])`, "g");
const SOLANA_GLOBAL = new RegExp(`(?<![A-Za-z0-9_])${SOLANA_PATTERN}(?![A-Za-z0-9_])`, "g");
const AUTO_GLOBAL = new RegExp(
  `(?<![A-Za-z0-9_])(?:${EVM_PATTERN}|${SOLANA_PATTERN})(?![A-Za-z0-9_])`,
  "g",
);

/** Remove markup sections and assets that only produce look-alike noise. */
export function stripHtmlNoise(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, " ")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript\s*>/gi, " ")
    .replace(/<template\b[^>]*>[\s\S]*?<\/template\s*>/gi, " ")
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg\s*>/gi, " ")
    .replace(/<head\b[^>]*>[\s\S]*?<\/head\s*>/gi, " ")
    .replace(/data:[a-zA-Z0-9/+.-]+;base64,[A-Za-z0-9+/=]+/g, " ");
}

function resolveSpecNetwork(
  sourceId: string,
  raw: HtmlSpec["network"],
): ManifestNetwork | undefined {
  if (raw === undefined) return undefined;
  if (raw === "multi" || raw === "unknown") return raw;
  const normalized = normalizeNetwork(raw);
  if (normalized === null) throw new HtmlError(`source ${sourceId} has unknown network "${String(raw)}"`);
  return normalized;
}

function validateSpec(spec: HtmlSpec): { addressKind: AddressKind; network: ManifestNetwork | undefined } {
  const addressKind = spec.addressKind ?? "auto";
  if (addressKind !== "evm" && addressKind !== "solana" && addressKind !== "auto") {
    throw new HtmlError(`source ${spec.sourceId} has unknown addressKind "${String(addressKind)}"`);
  }
  const network = resolveSpecNetwork(spec.sourceId, spec.network);
  if (network !== undefined && network !== "multi" && network !== "unknown") {
    if (network === "solana" && addressKind === "evm") {
      throw new HtmlError(
        `source ${spec.sourceId} addressKind "evm" is incompatible with network "solana"`,
      );
    }
    if (network !== "solana" && addressKind === "solana") {
      throw new HtmlError(
        `source ${spec.sourceId} addressKind "solana" is incompatible with network "${network}"`,
      );
    }
  }
  if (spec.addressRegex !== undefined) {
    try {
      // Validate the pattern eagerly; the global flag is added at extraction time.
      new RegExp(spec.addressRegex);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new HtmlError(`source ${spec.sourceId} has invalid addressRegex: ${message}`);
    }
  }
  return { addressKind, network };
}

function validateTableConfig(spec: HtmlSpec): HtmlTableConfig | undefined {
  const table = spec.table;
  if (table === undefined) return undefined;
  if (typeof table !== "object" || table === null || Array.isArray(table)) {
    throw new HtmlError(`source ${spec.sourceId} table must be an object`);
  }
  const allowed = new Set<string>(HTML_TABLE_FIELDS);
  const result: HtmlTableConfig = {};
  for (const [field, raw] of Object.entries(table)) {
    if (!allowed.has(field)) {
      throw new HtmlError(`source ${spec.sourceId} table has unknown field "${field}"`);
    }
    if (typeof raw === "number") {
      if (!Number.isInteger(raw) || raw < 0) {
        throw new HtmlError(
          `source ${spec.sourceId} table.${field} column index must be a non-negative integer`,
        );
      }
      result[field as HtmlTableField] = raw;
    } else if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (trimmed === "") {
        throw new HtmlError(`source ${spec.sourceId} table.${field} header name must be non-empty`);
      }
      result[field as HtmlTableField] = trimmed;
    } else {
      throw new HtmlError(
        `source ${spec.sourceId} table.${field} must be a header name or column index`,
      );
    }
  }
  if (result.address === undefined) {
    throw new HtmlError(`source ${spec.sourceId} table.address is required`);
  }
  return result;
}

function resolveCandidateNetwork(
  kind: "evm" | "solana",
  network: ManifestNetwork | undefined,
): SourceNetwork | null {
  if (kind === "evm") {
    if (network === undefined || network === "multi" || network === "unknown") return "unknown";
    if (network === "solana") return null;
    return network;
  }
  if (network === undefined || network === "multi" || network === "unknown") return "solana";
  if (network === "solana") return "solana";
  return null;
}

function canonicalCandidate(
  raw: string,
  addressKind: AddressKind,
  network: ManifestNetwork | undefined,
): { kind: "evm" | "solana"; network: SourceNetwork; address: string } | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  if (HEX_ADDRESS.test(trimmed)) {
    if (addressKind === "solana") return null;
    const resolved = resolveCandidateNetwork("evm", network);
    if (resolved === null) return null;
    return { kind: "evm", network: resolved, address: trimmed.toLowerCase() };
  }
  if (isStrictSolanaAddress(trimmed)) {
    if (addressKind === "evm") return null;
    const resolved = resolveCandidateNetwork("solana", network);
    if (resolved === null) return null;
    return { kind: "solana", network: resolved, address: trimmed };
  }
  return null;
}

interface RawMatch {
  value: string;
  index: number;
}

function matchPattern(html: string, spec: HtmlSpec, addressKind: AddressKind): RawMatch[] {
  const matches: RawMatch[] = [];
  if (spec.addressRegex !== undefined) {
    const regex = new RegExp(spec.addressRegex, "g");
    let match: RegExpExecArray | null;
    while ((match = regex.exec(html)) !== null) {
      if (match[0] === "") {
        regex.lastIndex += 1;
        continue;
      }
      // Prefer the first capture group when the pattern has one.
      const value = match[1] !== undefined ? match[1] : match[0];
      matches.push({ value, index: match.index });
    }
    return matches;
  }
  const regex =
    addressKind === "evm" ? EVM_GLOBAL : addressKind === "solana" ? SOLANA_GLOBAL : AUTO_GLOBAL;
  regex.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(html)) !== null) {
    matches.push({ value: match[0], index: match.index });
  }
  return matches;
}

function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body.startsWith("#")) {
      const hex = body[1] === "x" || body[1] === "X";
      const code = Number.parseInt(hex ? body.slice(2) : body.slice(1), hex ? 16 : 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return whole;
      try {
        return String.fromCodePoint(code);
      } catch {
        return whole;
      }
    }
    switch (body.toLowerCase()) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      case "nbsp":
        return " ";
      default:
        return whole;
    }
  });
}

function cellText(raw: string): string {
  const withoutTags = raw.replace(/<[^>]*>/g, " ");
  return decodeHtmlEntities(withoutTags).replace(/\s+/g, " ").trim();
}

interface TableRow {
  cells: string[];
  allHeaderCells: boolean;
}

function parseTableRows(tableHtml: string): TableRow[] {
  const rows: TableRow[] = [];
  const rowRegex = /<tr\b[^>]*>([\s\S]*?)<\/tr\s*>/gi;
  let rowMatch: RegExpExecArray | null;
  while ((rowMatch = rowRegex.exec(tableHtml)) !== null) {
    const cells: string[] = [];
    let allHeaderCells = true;
    const cellRegex = /<(t[dh])\b[^>]*>([\s\S]*?)<\/\1\s*>/gi;
    let cellMatch: RegExpExecArray | null;
    while ((cellMatch = cellRegex.exec(rowMatch[1]!)) !== null) {
      if (cellMatch[1]!.toLowerCase() !== "th") allHeaderCells = false;
      cells.push(cellText(cellMatch[2]!));
    }
    if (cells.length > 0) rows.push({ cells, allHeaderCells });
  }
  return rows;
}

function headerKey(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

function resolveTableColumns(
  table: HtmlTableConfig,
  header: string[] | undefined,
): Partial<Record<HtmlTableField, number>> {
  const byName = new Map<string, number>();
  if (header !== undefined) {
    header.forEach((cell, index) => {
      const key = headerKey(cell);
      if (key !== "" && !byName.has(key)) byName.set(key, index);
    });
  }
  const columns: Partial<Record<HtmlTableField, number>> = {};
  for (const field of HTML_TABLE_FIELDS) {
    const mapping = table[field];
    if (mapping === undefined) continue;
    if (typeof mapping === "number") {
      columns[field] = mapping;
      continue;
    }
    if (header === undefined) continue;
    const index = byName.get(headerKey(mapping));
    if (index !== undefined) columns[field] = index;
  }
  return columns;
}

function parseHtmlTable(
  cleanedHtml: string,
  spec: HtmlSpec,
  addressKind: AddressKind,
  network: ManifestNetwork | undefined,
  table: HtmlTableConfig,
): AdapterResult {
  const candidates: SourceCandidate[] = [];
  const errors: RowError[] = [];
  const seen = new Set<string>();
  const usesHeaderNames = HTML_TABLE_FIELDS.some((field) => typeof table[field] === "string");
  const context: SourceContext = {
    sourceId: spec.sourceId,
    sourceUrl: spec.sourceUrl ?? spec.url,
    network,
    verified: spec.verified ?? false,
    confidence: spec.confidence,
  };

  const tableBodies: string[] = [];
  const tableRegex = /<table\b[^>]*>([\s\S]*?)<\/table\s*>/gi;
  let tableMatch: RegExpExecArray | null;
  while ((tableMatch = tableRegex.exec(cleanedHtml)) !== null) {
    tableBodies.push(tableMatch[1]!);
  }
  if (tableBodies.length === 0) {
    return {
      sourceId: spec.sourceId,
      candidates: [],
      errors: [
        {
          row: 0,
          sourceId: spec.sourceId,
          field: "address",
          message: "no <table> element found for table extraction",
        },
      ],
    };
  }

  let rowNumber = 0;
  let matchedTable = false;
  for (const tableBody of tableBodies) {
    const rows = parseTableRows(tableBody);
    if (rows.length === 0) continue;
    const header = usesHeaderNames ? rows[0]!.cells : undefined;
    const columns = resolveTableColumns(table, header);
    if (columns.address === undefined) continue;
    matchedTable = true;
    const dataRows = usesHeaderNames
      ? rows.slice(1)
      : rows.filter((row) => !row.allHeaderCells);
    if (dataRows.length === 0) continue;

    for (const row of dataRows) {
      rowNumber += 1;
      const cell = (field: HtmlTableField): string | undefined => {
        const index = columns[field];
        if (index === undefined || index < 0 || index >= row.cells.length) return undefined;
        return row.cells[index];
      };
      const rawAddress = cell("address");
      if (rawAddress === undefined || rawAddress.trim() === "") {
        errors.push({
          row: rowNumber,
          sourceId: spec.sourceId,
          field: "address",
          message: "missing address",
          raw: { cells: [...row.cells] },
        });
        continue;
      }
      const resolved = canonicalCandidate(rawAddress, addressKind, network);
      if (resolved === null) {
        errors.push({
          row: rowNumber,
          sourceId: spec.sourceId,
          field: "address",
          message: `invalid address: ${rawAddress}`,
          raw: { cells: [...row.cells] },
        });
        continue;
      }
      const record: Record<string, unknown> = {
        address: resolved.address,
        network: resolved.network,
      };
      for (const field of HTML_TABLE_FIELDS) {
        if (field === "address") continue;
        const value = cell(field);
        if (value !== undefined && value !== "") record[field] = value;
      }
      const normalized = normalizeRecord(record, context, rowNumber);
      if (normalized.error !== undefined) {
        errors.push(normalized.error);
        continue;
      }
      if (normalized.candidate === undefined) continue;
      const key = `${normalized.candidate.network}:${normalized.candidate.address}`;
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push(normalized.candidate);
    }
  }

  if (!matchedTable) {
    errors.push({
      row: 0,
      sourceId: spec.sourceId,
      field: "address",
      message: `table header for address ("${String(table.address)}") not found`,
    });
  }
  return { sourceId: spec.sourceId, candidates, errors };
}

/**
 * Pure HTML -> normalized candidates. When `spec.table` is absent, extraction
 * order is the page's first-seen order; duplicates are dropped and ranks are
 * 1-based. When `spec.table` is present, table rows are mapped to canonical
 * fields and the address scan is not used.
 */
export function parseHtmlAddresses(html: string, spec: HtmlSpec): AdapterResult {
  const { addressKind, network } = validateSpec(spec);
  const table = validateTableConfig(spec);
  const cleaned = stripHtmlNoise(html);
  if (table !== undefined) {
    return parseHtmlTable(cleaned, spec, addressKind, network, table);
  }
  const matches = matchPattern(cleaned, spec, addressKind);
  const verified = spec.verified ?? false;
  const rawConfidence = spec.confidence ?? defaultConfidence(verified);
  const confidence = Number.isFinite(rawConfidence)
    ? Math.min(1, Math.max(0, rawConfidence))
    : 0;
  const sourceUrl = spec.sourceUrl ?? spec.url;
  const seen = new Set<string>();
  const candidates: SourceCandidate[] = [];
  for (const match of matches) {
    const resolved = canonicalCandidate(match.value, addressKind, network);
    if (resolved === null) continue;
    const key = `${resolved.network}:${resolved.address}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const rank = candidates.length + 1;
    const observedAt = null;
    const evidence = {
      sourceId: spec.sourceId,
      sourceUrl,
      verified,
      confidence,
      observedAt,
    };
    candidates.push({
      network: resolved.network,
      address: resolved.address,
      sourceId: spec.sourceId,
      sourceUrl,
      rank,
      observedAt,
      raw: { address: match.value, index: match.index, kind: resolved.kind },
      confidence,
      verified,
      evidence,
    });
  }
  return { sourceId: spec.sourceId, candidates, errors: [] };
}

function buildHeaders(
  spec: HtmlSpec,
  env: Record<string, string | undefined>,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [header, envName] of Object.entries(spec.headersEnv ?? {})) {
    if (header.trim() === "" || typeof envName !== "string" || envName.trim() === "") {
      throw new HtmlError(`invalid headersEnv entry for source ${spec.sourceId}`);
    }
    const value = env[envName];
    if (value === undefined || value === "") {
      throw new HtmlError(
        `missing environment variable ${envName} for header ${header} (source ${spec.sourceId})`,
      );
    }
    headers[header] = value;
  }
  return headers;
}

/**
 * Fetch an HTML leaderboard page and extract addresses. Injectable `fetch`,
 * `env`, and `cache` keep tests offline; HTTP/timeout failures surface as
 * HtmlError. Only successful (2xx + non-empty, shape-valid) pages are cached.
 */
export async function fetchHtmlSource(
  spec: HtmlSpec,
  deps: HtmlDeps = {},
): Promise<AdapterResult> {
  const url = spec.url?.trim() ?? "";
  if (url === "") throw new HtmlError(`source ${spec.sourceId} has no URL`);
  const timeoutMs = spec.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new HtmlError(`timeoutMs for source ${spec.sourceId} must be a positive number`);
  }
  // Validate the spec before making any request (bad regex/network/table).
  validateSpec(spec);
  validateTableConfig(spec);

  const cache = deps.cache === undefined ? undefined : new HttpCache(deps.cache);
  const cacheInput: HttpCacheKeyInput = { method: "GET", url, body: undefined };
  if (cache !== undefined) {
    const cached = cache.read<string>("html", cacheInput);
    if (typeof cached === "string" && cached.trim() !== "") {
      const cachedResult = parseHtmlAddresses(cached, spec);
      if (!cachedResult.errors.some((error) => error.row === 0)) return cachedResult;
    }
  }

  const env = deps.env ?? process.env;
  const headers = buildHeaders(spec, env);
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response: Response;
    try {
      response = await fetchFn(url, {
        method: "GET",
        headers,
        signal: controller.signal,
      });
    } catch (error) {
      if (controller.signal.aborted) {
        throw new HtmlError(`request timed out after ${timeoutMs}ms: ${url}`);
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new HtmlError(`request failed for ${spec.sourceId}: ${message}`);
    }
    if (!response.ok) {
      let snippet = "";
      try {
        const text = await response.text();
        snippet = text.replace(/\s+/g, " ").trim().slice(0, 200);
      } catch {
        snippet = "";
      }
      throw new HtmlError(
        `HTTP ${response.status} from ${url}${snippet === "" ? "" : `: ${snippet}`}`,
      );
    }
    let html: string;
    try {
      html = await response.text();
    } catch (error) {
      if (controller.signal.aborted) {
        throw new HtmlError(`request timed out after ${timeoutMs}ms: ${url}`);
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new HtmlError(`invalid HTML response from ${url}: ${message}`);
    }
    const result = parseHtmlAddresses(html, spec);
    if (
      cache !== undefined &&
      html.trim() !== "" &&
      !result.errors.some((error) => error.row === 0)
    ) {
      try {
        cache.write("html", cacheInput, html);
      } catch {
        // Cache writes are best-effort; a cache failure must not drop results.
      }
    }
    return result;
  } finally {
    clearTimeout(timer);
  }
}
