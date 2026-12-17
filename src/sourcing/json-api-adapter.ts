/**
 * Generic JSON-API adapter driven by a manifest entry. The pure payload
 * parser is separate from HTTP so tests never touch the network. Header
 * values come from environment variables named in the manifest; no secret
 * is ever stored in config or output.
 *
 * Optional bounded pagination appends/replaces query parameters from the
 * manifest `pagination` config. Optional caching stores only successful
 * (2xx + shape-valid) responses keyed by method + URL + request body; headers
 * and their secrets never enter the cache key or file.
 */
import { isRecord } from "./guards";
import { HttpCache, type HttpCacheKeyInput } from "./http-cache";
import { collectRows, getDotPath, resolveMapping } from "./normalize";
import {
  JSON_API_PAGINATION_MAX_PAGES,
  type AdapterResult,
  type JsonApiDeps,
  type JsonApiPagination,
  type JsonApiSpec,
  type RowError,
  type SourceContext,
} from "./types";

export class JsonApiError extends Error {}

const DEFAULT_TIMEOUT_MS = 15_000;

/** Traverse an optional dot path and return the candidate rows. */
function extractRows(
  payload: unknown,
  spec: JsonApiSpec,
): { rows: unknown[]; error?: string } {
  const path = spec.jsonPath?.trim() ?? "";
  if (path === "") {
    if (Array.isArray(payload)) return { rows: payload };
    return { rows: [], error: "expected a JSON array response (or set jsonPath)" };
  }
  const leaf = getDotPath(payload, path);
  if (leaf === undefined) return { rows: [], error: `jsonPath "${path}" not found` };
  if (Array.isArray(leaf)) return { rows: leaf };
  if (isRecord(leaf)) return { rows: [leaf] };
  return { rows: [], error: `jsonPath "${path}" did not resolve to an array or object` };
}

/** Pure parse function: response JSON -> normalized candidates and row errors. */
export function parseJsonApiPayload(payload: unknown, spec: JsonApiSpec): AdapterResult {
  const mapping = resolveMapping(spec.mapping);
  const extracted = extractRows(payload, spec);
  if (extracted.error !== undefined) {
    const error: RowError = {
      row: 0,
      sourceId: spec.sourceId,
      message: extracted.error,
    };
    return { sourceId: spec.sourceId, candidates: [], errors: [error] };
  }
  const context: SourceContext = {
    sourceId: spec.sourceId,
    sourceUrl: spec.sourceUrl ?? spec.url,
    network: spec.network,
    verified: spec.verified ?? false,
    confidence: spec.confidence,
    mapping: spec.mapping,
  };
  const rows = extracted.rows.map((raw, index) => ({ raw, row: index + 1 }));
  return collectRows(rows, context, mapping);
}

interface NormalizedPagination {
  pageParam: string;
  start: number;
  pageSizeParam: string;
  pageSize?: number;
  maxPages: number;
  hasMorePath?: string;
}

function normalizePagination(spec: JsonApiSpec): NormalizedPagination | undefined {
  const raw: JsonApiPagination | undefined = spec.pagination;
  if (raw === undefined) return undefined;
  if (typeof raw.pageParam !== "string" || raw.pageParam.trim() === "") {
    throw new JsonApiError(`pagination for source ${spec.sourceId} requires a non-empty pageParam`);
  }
  const start = raw.start ?? 0;
  if (!Number.isInteger(start) || start < 0) {
    throw new JsonApiError(`pagination.start for source ${spec.sourceId} must be a non-negative integer`);
  }
  const pageSizeParam =
    raw.pageSizeParam === undefined ? "pageSize" : raw.pageSizeParam.trim();
  if (pageSizeParam === "") {
    throw new JsonApiError(`pagination.pageSizeParam for source ${spec.sourceId} must be non-empty`);
  }
  let pageSize: number | undefined;
  if (raw.pageSize !== undefined) {
    if (!Number.isInteger(raw.pageSize) || raw.pageSize <= 0) {
      throw new JsonApiError(`pagination.pageSize for source ${spec.sourceId} must be a positive integer`);
    }
    pageSize = raw.pageSize;
  }
  const maxPages = raw.maxPages ?? 1;
  if (!Number.isInteger(maxPages) || maxPages < 1) {
    throw new JsonApiError(`pagination.maxPages for source ${spec.sourceId} must be a positive integer`);
  }
  let hasMorePath: string | undefined;
  if (raw.hasMorePath !== undefined) {
    const trimmed = raw.hasMorePath.trim();
    if (trimmed === "") {
      throw new JsonApiError(`pagination.hasMorePath for source ${spec.sourceId} must be non-empty`);
    }
    hasMorePath = trimmed;
  }
  return {
    pageParam: raw.pageParam.trim(),
    start,
    pageSizeParam,
    ...(pageSize === undefined ? {} : { pageSize }),
    maxPages: Math.min(maxPages, JSON_API_PAGINATION_MAX_PAGES),
    ...(hasMorePath === undefined ? {} : { hasMorePath }),
  };
}

function buildPageUrl(baseUrl: string, pagination: NormalizedPagination, page: number): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new JsonApiError(`invalid URL "${baseUrl}" for paginated source`);
  }
  url.searchParams.set(pagination.pageParam, String(page));
  if (pagination.pageSize !== undefined) {
    url.searchParams.set(pagination.pageSizeParam, String(pagination.pageSize));
  }
  return url.toString();
}

function buildHeaders(
  spec: JsonApiSpec,
  env: Record<string, string | undefined>,
  method: "GET" | "POST",
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [header, envName] of Object.entries(spec.headersEnv ?? {})) {
    if (header.trim() === "" || typeof envName !== "string" || envName.trim() === "") {
      throw new JsonApiError(`invalid headersEnv entry for source ${spec.sourceId}`);
    }
    const value = env[envName];
    if (value === undefined || value === "") {
      throw new JsonApiError(
        `missing environment variable ${envName} for header ${header} (source ${spec.sourceId})`,
      );
    }
    headers[header] = value;
  }
  if (method === "POST" && !Object.keys(headers).some((key) => key.toLowerCase() === "content-type")) {
    headers["content-type"] = "application/json";
  }
  return headers;
}

async function fetchJsonPayload(
  spec: JsonApiSpec,
  url: string,
  method: "GET" | "POST",
  body: string | undefined,
  headers: Record<string, string>,
  timeoutMs: number,
  fetchFn: typeof fetch,
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response: Response;
    try {
      response = await fetchFn(url, {
        method,
        headers,
        body,
        signal: controller.signal,
      });
    } catch (error) {
      if (controller.signal.aborted) {
        throw new JsonApiError(`request timed out after ${timeoutMs}ms: ${url}`);
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new JsonApiError(`request failed for ${spec.sourceId}: ${message}`);
    }

    if (!response.ok) {
      let snippet = "";
      try {
        const text = await response.text();
        snippet = text.replace(/\s+/g, " ").trim().slice(0, 200);
      } catch {
        snippet = "";
      }
      throw new JsonApiError(
        `HTTP ${response.status} from ${url}${snippet === "" ? "" : `: ${snippet}`}`,
      );
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch (error) {
      if (controller.signal.aborted) {
        throw new JsonApiError(`request timed out after ${timeoutMs}ms: ${url}`);
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new JsonApiError(`invalid JSON response from ${url}: ${message}`);
    }
    return payload;
  } finally {
    clearTimeout(timer);
  }
}

function hasShapeError(result: AdapterResult): boolean {
  return result.errors.some((error) => error.row === 0);
}

/**
 * Fetch a JSON endpoint and parse it. Injectable `fetch`, `env`, and `cache`
 * keep tests offline. Timeouts abort each request; HTTP and JSON errors
 * surface as `JsonApiError`.
 */
export async function fetchJsonApiSource(
  spec: JsonApiSpec,
  deps: JsonApiDeps = {},
): Promise<AdapterResult> {
  const url = spec.url?.trim() ?? "";
  if (url === "") throw new JsonApiError(`source ${spec.sourceId} has no URL`);
  const method = spec.method ?? "GET";
  if (method !== "GET" && method !== "POST") {
    throw new JsonApiError(`unsupported method ${String(method)} for source ${spec.sourceId}`);
  }
  if (spec.body !== undefined && method !== "POST") {
    throw new JsonApiError(`body for source ${spec.sourceId} requires method POST`);
  }
  const timeoutMs = spec.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new JsonApiError(`timeoutMs for source ${spec.sourceId} must be a positive number`);
  }
  const pagination = normalizePagination(spec);

  const env = deps.env ?? process.env;
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const body = method === "POST" && spec.body !== undefined ? JSON.stringify(spec.body) : undefined;
  const cache = deps.cache === undefined ? undefined : new HttpCache(deps.cache);

  if (pagination === undefined) {
    // Existing single-request behavior: URL string is used verbatim.
    const cacheInput: HttpCacheKeyInput = { method, url, body };
    if (cache !== undefined) {
      const cached = cache.read<unknown>("json", cacheInput);
      if (cached !== undefined) {
        const cachedShape = parseJsonApiPayload(cached, spec);
        if (!hasShapeError(cachedShape)) return cachedShape;
      }
    }
    const headers = buildHeaders(spec, env, method);
    const payload = await fetchJsonPayload(spec, url, method, body, headers, timeoutMs, fetchFn);
    const result = parseJsonApiPayload(payload, spec);
    if (cache !== undefined && !hasShapeError(result)) {
      try {
        cache.write("json", cacheInput, payload);
      } catch {
        // Cache writes are best-effort; a cache failure must not drop results.
      }
    }
    return result;
  }

  const combined: AdapterResult = { sourceId: spec.sourceId, candidates: [], errors: [] };
  for (let offset = 0; offset < pagination.maxPages; offset++) {
    const page = pagination.start + offset;
    const requestUrl = buildPageUrl(url, pagination, page);
    const cacheInput: HttpCacheKeyInput = { method, url: requestUrl, body };

    let payload: unknown;
    let fromCache = false;
    if (cache !== undefined) {
      const cached = cache.read<unknown>("json", cacheInput);
      if (cached !== undefined) {
        const cachedShape = parseJsonApiPayload(cached, spec);
        if (!hasShapeError(cachedShape)) {
          payload = cached;
          fromCache = true;
        }
      }
    }
    if (!fromCache) {
      const headers = buildHeaders(spec, env, method);
      payload = await fetchJsonPayload(spec, requestUrl, method, body, headers, timeoutMs, fetchFn);
      if (cache !== undefined) {
        const shapeCheck = parseJsonApiPayload(payload, spec);
        if (!hasShapeError(shapeCheck)) {
          try {
            cache.write("json", cacheInput, payload);
          } catch {
            // Cache writes are best-effort; a cache failure must not drop results.
          }
        }
      }
    }

    const pageResult = parseJsonApiPayload(payload, spec);
    const shapeError = hasShapeError(pageResult);
    for (const error of pageResult.errors) combined.errors.push({ ...error, page });
    combined.candidates.push(...pageResult.candidates);
    if (shapeError) break;
    const rowCount =
      pageResult.candidates.length + pageResult.errors.filter((error) => error.row > 0).length;
    if (rowCount === 0) break;
    if (pagination.hasMorePath !== undefined && !getDotPath(payload, pagination.hasMorePath)) {
      break;
    }
  }
  return combined;
}
