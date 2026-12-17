/**
 * Generic JSON-API adapter driven by a manifest entry. The pure payload
 * parser is separate from HTTP so tests never touch the network. Header
 * values come from environment variables named in the manifest; no secret
 * is ever stored in config or output.
 */
import { isRecord } from "./guards";
import { collectRows, getDotPath, resolveMapping } from "./normalize";
import type {
  AdapterResult,
  JsonApiDeps,
  JsonApiSpec,
  RowError,
  SourceContext,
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

/**
 * Fetch a JSON endpoint and parse it. Injectable `fetch` and `env` keep
 * tests offline. Timeouts abort the request; HTTP and JSON errors surface
 * as `JsonApiError`.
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

  const env = deps.env ?? process.env;
  const headers = buildHeaders(spec, env, method);
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const body = method === "POST" && spec.body !== undefined ? JSON.stringify(spec.body) : undefined;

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
    return parseJsonApiPayload(payload, spec);
  } finally {
    clearTimeout(timer);
  }
}
