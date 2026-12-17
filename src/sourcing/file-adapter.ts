/**
 * File adapter: CSV, JSON, and JSONL leaderboard exports with configurable
 * column mapping. A bad row becomes a `RowError`; the rest of the file
 * still yields candidates.
 */
import { readFileSync } from "node:fs";
import { isRecord } from "./guards";
import { collectRows, resolveMapping } from "./normalize";
import type { AdapterResult, RowError, SourceCandidate, SourceContext } from "./types";

export type InputFormat = "csv" | "json" | "jsonl";

export interface CsvParseResult {
  headers: string[];
  records: Record<string, string>[];
}

/**
 * Minimal RFC-4180-style CSV parser: quoted fields, escaped quotes, commas
 * and newlines inside quotes, CRLF, and a UTF-8 BOM.
 */
export function parseCsv(text: string): CsvParseResult {
  const input = text.startsWith("\ufeff") ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let i = 0;

  while (i < input.length) {
    const ch = input[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i += 1;
        continue;
      }
      field += ch;
      i += 1;
      continue;
    }
    if (ch === '"' && field === "") {
      inQuotes = true;
      i += 1;
      continue;
    }
    if (ch === ",") {
      row.push(field);
      field = "";
      i += 1;
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && input[i + 1] === "\n") i += 1;
      row.push(field);
      field = "";
      rows.push(row);
      row = [];
      i += 1;
      continue;
    }
    field += ch;
    i += 1;
  }

  if (inQuotes) throw new Error("unterminated quoted CSV field");
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  const nonEmpty = rows.filter((cells) => cells.some((cell) => cell.trim() !== ""));
  if (nonEmpty.length === 0) return { headers: [], records: [] };

  const headers = nonEmpty[0]!.map((header) => header.trim());
  const records: Record<string, string>[] = [];
  for (const cells of nonEmpty.slice(1)) {
    const record: Record<string, string> = {};
    for (let index = 0; index < headers.length; index++) {
      const header = headers[index]!;
      if (header === "") continue;
      record[header] = cells[index] ?? "";
    }
    records.push(record);
  }
  return { headers, records };
}

export function detectFormat(path: string, content: string): InputFormat {
  const lower = path.toLowerCase();
  if (lower.endsWith(".csv")) return "csv";
  if (lower.endsWith(".jsonl") || lower.endsWith(".ndjson")) return "jsonl";
  if (lower.endsWith(".json")) return "json";
  const first = content.trimStart()[0];
  if (first === "[") return "json";
  if (first === "{") return "jsonl";
  if (lower.endsWith(".tsv")) {
    throw new Error("TSV is not supported; use CSV with comma separators");
  }
  throw new Error(`cannot determine format for ${path}; use .csv, .json, or .jsonl`);
}

function parseJsonl(content: string, context: SourceContext): AdapterResult {
  const candidates: SourceCandidate[] = [];
  const errors: RowError[] = [];
  const mapping = resolveMapping(context.mapping);
  const lines = content.split(/\r?\n/);
  const rows: Array<{ raw: unknown; row: number }> = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const trimmed = line.trim();
    if (trimmed === "") continue;
    const rowNumber = index + 1;
    try {
      rows.push({ raw: JSON.parse(trimmed), row: rowNumber });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push({
        row: rowNumber,
        sourceId: context.sourceId,
        message: `invalid JSON: ${message}`,
        raw: line,
      });
    }
  }
  const result = collectRows(rows, context, mapping);
  candidates.push(...result.candidates);
  errors.push(...result.errors);
  errors.sort((a, b) => a.row - b.row);
  return { sourceId: context.sourceId, candidates, errors };
}

/** Pure content -> adapter result for a file format. */
export function parseFileContent(
  content: string,
  format: InputFormat,
  context: SourceContext,
): AdapterResult {
  if (format === "csv") {
    const { records } = parseCsv(content);
    const rows = records.map((record, index) => ({ raw: record, row: index + 1 }));
    return collectRows(rows, context);
  }
  if (format === "jsonl") return parseJsonl(content, context);
  if (format === "json") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(content.startsWith("\ufeff") ? content.slice(1) : content);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`invalid JSON: ${message}`);
    }
    if (!Array.isArray(parsed)) {
      throw new Error("JSON input must be an array of records");
    }
    const rows = parsed.map((raw, index) => ({ raw, row: index + 1 }));
    return collectRows(rows, context);
  }
  throw new Error(`unsupported format: ${String(format)}`);
}

export interface FileAdapterOptions {
  format?: InputFormat;
  readFile?: (path: string) => string;
}

/** Read and parse a local CSV/JSON/JSONL file. */
export function loadFileSource(
  path: string,
  context: SourceContext,
  options: FileAdapterOptions = {},
): AdapterResult {
  const read = options.readFile ?? ((target: string) => readFileSync(target, "utf8"));
  const content = read(path);
  const format = options.format ?? detectFormat(path, content);
  return parseFileContent(content, format, context);
}
