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
 * - unique addresses are kept in first-seen order; rank is that 1-based order.
 */
import {
  defaultConfidence,
  HEX_ADDRESS,
  isStrictSolanaAddress,
  normalizeNetwork,
} from "./normalize";
import type {
  AdapterResult,
  AddressKind,
  HtmlDeps,
  HtmlSpec,
  ManifestNetwork,
  SourceCandidate,
  SourceNetwork,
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

/**
 * Pure HTML -> normalized candidates. Extraction order is the page's
 * first-seen order; duplicates are dropped and ranks are 1-based.
 */
export function parseHtmlAddresses(html: string, spec: HtmlSpec): AdapterResult {
  const { addressKind, network } = validateSpec(spec);
  const cleaned = stripHtmlNoise(html);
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
 * Fetch an HTML leaderboard page and extract addresses. Injectable `fetch`
 * and `env` keep tests offline; HTTP/timeout failures surface as HtmlError.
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
  // Validate the spec before making any request (bad regex or network).
  validateSpec(spec);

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
    return parseHtmlAddresses(html, spec);
  } finally {
    clearTimeout(timer);
  }
}
