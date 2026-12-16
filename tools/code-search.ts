/**
 * Semantic code search over this repository using the local OpenAI-compatible
 * embedding service (default http://127.0.0.1:8018/v1/embeddings).
 *
 * Indexes line chunks of the chosen paths and ranks them by cosine similarity
 * with the query embedding. The index is cached under `.cache/` and rebuilt
 * when files change or with `--rebuild`.
 */
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";

export interface CodeChunk {
  path: string;
  start: number;
  end: number;
  text: string;
}

export interface EmbeddedChunk {
  path: string;
  start: number;
  end: number;
  vector: number[];
}

export interface IndexFile {
  version: 2;
  model: string;
  endpoint: string;
  maxChars: number;
  files: Array<{ path: string; mtimeMs: number; size: number }>;
  chunks: EmbeddedChunk[];
}

export interface SearchHit {
  path: string;
  start: number;
  end: number;
  score: number;
  preview: string;
}

const INCLUDE_EXTENSIONS: Record<string, true> = {
  ".ts": true,
  ".md": true,
  ".tla": true,
  ".py": true,
  ".cfg": true,
  ".json": true,
};
const SKIP_DIRS: Record<string, true> = {
  node_modules: true,
  ".git": true,
  data: true,
  dist: true,
  exports: true,
  ".cache": true,
  ".herd-swarm": true,
  ".herd-dispatch": true,
  ".pi": true,
};
const DEFAULT_ENDPOINT = "http://127.0.0.1:8018/v1/embeddings";
const DEFAULT_MODEL = "Qwen3-Embedding-0.6B";
const CHUNK_LINES = 40;
const CHUNK_OVERLAP = 8;
const BATCH_SIZE = 8;
const DEFAULT_MAX_CHARS = 1500;

export function chunkText(
  relPath: string,
  content: string,
  window = CHUNK_LINES,
  overlap = CHUNK_OVERLAP,
): CodeChunk[] {
  const lines = content.split(/\r?\n/);
  if (lines.length === 0) return [];
  const step = Math.max(1, window - overlap);
  const chunks: CodeChunk[] = [];
  for (let start = 0; start < lines.length; start += step) {
    const end = Math.min(lines.length, start + window);
    const text = lines.slice(start, end).join("\n");
    if (text.trim() === "") {
      if (end >= lines.length) break;
      continue;
    }
    chunks.push({ path: relPath, start: start + 1, end, text });
    if (end >= lines.length) break;
  }
  return chunks;
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length) throw new Error(`dimension mismatch: ${a.length} vs ${b.length}`);
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const av = a[i]!;
    const bv = b[i]!;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / Math.sqrt(normA * normB);
}

export function collectFiles(root: string, paths: string[]): string[] {
  const files: string[] = [];
  const visit = (target: string): void => {
    let info;
    try {
      info = statSync(target);
    } catch {
      return;
    }
    if (info.isDirectory()) {
      for (const entry of readdirSync(target)) {
        if (entry.startsWith(".") || SKIP_DIRS[entry]) continue;
        visit(join(target, entry));
      }
      return;
    }
    if (!info.isFile()) return;
    if (!INCLUDE_EXTENSIONS[extname(target)]) return;
    files.push(relative(root, target));
  };
  for (const p of paths) {
    if (p === "") continue;
    visit(resolve(root, p));
  }
  return [...new Set(files)].sort();
}

export function embeddingsUrl(endpoint: string): string {
  const trimmed = endpoint.replace(/\/+$/, "");
  return trimmed.endsWith("/embeddings") ? trimmed : `${trimmed}/embeddings`;
}

export async function embedTexts(
  texts: string[],
  options: { endpoint?: string; model?: string } = {},
): Promise<number[][]> {
  const endpoint = embeddingsUrl(options.endpoint ?? DEFAULT_ENDPOINT);
  const model = options.model ?? DEFAULT_MODEL;
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += BATCH_SIZE) {
    const batch = texts.slice(i, i + BATCH_SIZE);
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, input: batch, encoding_format: "float" }),
      signal: AbortSignal.timeout(300_000),
    });
    const body = (await response.json()) as {
      data?: Array<{ index?: number; embedding?: number[] }>;
      error?: { message?: string };
    };
    if (!response.ok || !Array.isArray(body.data)) {
      throw new Error(
        `embedding request failed (${response.status}): ${body.error?.message ?? "no data"}`,
      );
    }
    const sorted = [...body.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    if (sorted.length !== batch.length) {
      throw new Error(`embedding count mismatch: expected ${batch.length}, got ${sorted.length}`);
    }
    for (const item of sorted) {
      if (!Array.isArray(item.embedding) || item.embedding.length === 0) {
        throw new Error("embedding response missing vector data");
      }
      out.push(item.embedding);
    }
    process.stderr.write(`embedded ${Math.min(i + BATCH_SIZE, texts.length)}/${texts.length}\n`);
  }
  return out;
}

export async function buildIndex(options: {
  root: string;
  paths: string[];
  endpoint?: string;
  model?: string;
  maxChunks?: number;
  maxChars?: number;
}): Promise<{ index: IndexFile; files: Array<{ path: string; mtimeMs: number; size: number }> }> {
  const files = collectFiles(options.root, options.paths);
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
  const manifest: IndexFile["files"] = [];
  const allChunks: CodeChunk[] = [];
  for (const rel of files) {
    const full = join(options.root, rel);
    const info = statSync(full);
    manifest.push({ path: rel, mtimeMs: info.mtimeMs, size: info.size });
    if (options.maxChunks !== undefined && allChunks.length >= options.maxChunks) continue;
    const content = readFileSync(full, "utf8");
    for (const chunk of chunkText(rel, content)) {
      allChunks.push(chunk);
      if (options.maxChunks !== undefined && allChunks.length >= options.maxChunks) break;
    }
  }
  const texts = allChunks.map((chunk) =>
    `File: ${chunk.path} (lines ${chunk.start}-${chunk.end})\n${chunk.text}`.slice(0, maxChars),
  );
  const vectors = await embedTexts(texts, options);
  const index: IndexFile = {
    version: 2,
    model: options.model ?? DEFAULT_MODEL,
    endpoint: options.endpoint ?? DEFAULT_ENDPOINT,
    maxChars,
    files: manifest,
    chunks: allChunks.map((chunk, i) => ({
      path: chunk.path,
      start: chunk.start,
      end: chunk.end,
      vector: vectors[i]!,
    })),
  };
  return { index, files: manifest };
}

export function indexIsFresh(
  index: IndexFile,
  root: string,
  paths: string[],
  endpoint: string,
  model: string,
  maxChars: number,
): boolean {
  if (
    index.version !== 2 ||
    index.endpoint !== endpoint ||
    index.model !== model ||
    index.maxChars !== maxChars
  ) {
    return false;
  }
  const current = collectFiles(root, paths);
  const expected = new Map(index.files.map((f) => [f.path, f]));
  if (current.length !== index.files.length) return false;
  for (const rel of current) {
    const meta = expected.get(rel);
    if (!meta) return false;
    const info = statSync(join(root, rel));
    if (info.mtimeMs !== meta.mtimeMs || info.size !== meta.size) return false;
  }
  return true;
}

export function rankChunks(index: IndexFile, queryVec: number[], top: number): SearchHit[] {
  return index.chunks
    .map((chunk) => ({ chunk, score: cosineSimilarity(queryVec, chunk.vector) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, top)
    .map(({ chunk, score }) => ({
      path: chunk.path,
      start: chunk.start,
      end: chunk.end,
      score,
      preview: "",
    }));
}

interface CliOptions {
  query: string | null;
  root: string;
  paths: string[];
  endpoint: string;
  model: string;
  cache: string;
  top: number;
  maxChars: number;
  rebuild: boolean;
  indexOnly: boolean;
  json: boolean;
  maxChunks?: number;
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    query: null,
    root: process.cwd(),
    paths: ["src", "tools", "model", "docs", "README.md"],
    endpoint: process.env.EMBEDDING_BASE_URL ?? DEFAULT_ENDPOINT,
    model: process.env.CODE_EMBEDDING_MODEL ?? DEFAULT_MODEL,
    cache: ".cache/code-embedding-index.json",
    top: 5,
    maxChars: DEFAULT_MAX_CHARS,
    rebuild: false,
    indexOnly: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const next = (): string => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`missing value for ${arg}`);
      return value;
    };
    switch (arg) {
      case "--root":
        options.root = resolve(next());
        break;
      case "--paths":
        options.paths = next().split(",").map((p) => p.trim()).filter(Boolean);
        break;
      case "--endpoint":
        options.endpoint = next();
        break;
      case "--model":
        options.model = next();
        break;
      case "--cache":
        options.cache = next();
        break;
      case "--top":
        options.top = Math.max(1, Number(next()));
        break;
      case "--max-chunks":
        options.maxChunks = Math.max(1, Number(next()));
        break;
      case "--max-chars":
        options.maxChars = Math.max(1, Number(next()));
        break;
      case "--rebuild":
        options.rebuild = true;
        break;
      case "--index-only":
        options.indexOnly = true;
        break;
      case "--json":
        options.json = true;
        break;
      case "--help":
      case "-h":
        process.stdout.write(
          "Usage: bun run tools/code-search.ts \"<query>\" [--top N] [--paths src,tools] [--root dir] [--endpoint URL] [--cache path] [--rebuild] [--index-only] [--json]\n",
        );
        process.exit(0);
      default:
        if (arg.startsWith("--")) throw new Error(`unknown flag: ${arg}`);
        if (options.query === null) options.query = arg;
        else throw new Error(`unexpected argument: ${arg}`);
    }
  }
  if (!Number.isFinite(options.top) || options.top < 1) throw new Error("--top must be >= 1");
  return options;
}

export async function main(argv: string[]): Promise<number> {
  const options = parseArgs(argv);
  if (!options.indexOnly && (options.query === null || options.query.trim() === "")) {
    throw new Error("query is required unless --index-only is set");
  }
  const cachePath = resolve(options.root, options.cache);
  let index: IndexFile | null = null;
  if (!options.rebuild) {
    try {
      const cached = JSON.parse(readFileSync(cachePath, "utf8")) as IndexFile;
      if (
        indexIsFresh(
          cached,
          options.root,
          options.paths,
          options.endpoint,
          options.model,
          options.maxChars,
        )
      ) {
        index = cached;
        process.stderr.write(`reusing index: ${cached.chunks.length} chunks (${cachePath})\n`);
      }
    } catch {
      // build below
    }
  }
  if (index === null) {
    process.stderr.write(`indexing ${options.root} paths=${options.paths.join(",")}\n`);
    const built = await buildIndex({
      root: options.root,
      paths: options.paths,
      endpoint: options.endpoint,
      model: options.model,
      maxChunks: options.maxChunks,
      maxChars: options.maxChars,
    });
    index = built.index;
    mkdirSync(dirname(cachePath), { recursive: true });
    writeFileSync(cachePath, `${JSON.stringify(index)}\n`, "utf8");
    process.stderr.write(`built index: ${index.chunks.length} chunks (${cachePath})\n`);
  }
  if (options.indexOnly) {
    const summary = {
      indexed: true,
      files: index.files.length,
      chunks: index.chunks.length,
      model: index.model,
      endpoint: embeddingsUrl(options.endpoint),
      cache: cachePath,
    };
    process.stdout.write(`${JSON.stringify(summary)}\n`);
    return 0;
  }
  const [queryVec] = await embedTexts([options.query!], {
    endpoint: options.endpoint,
    model: options.model,
  });
  const hits = rankChunks(index, queryVec!, options.top);
  for (const hit of hits) {
    const lines = readFileSync(join(options.root, hit.path), "utf8").split(/\r?\n/);
    hit.preview = lines.slice(hit.start - 1, Math.min(hit.end, hit.start + 5)).join("\n");
  }
  if (options.json) {
    process.stdout.write(`${JSON.stringify(hits, null, 2)}\n`);
  } else {
    for (const hit of hits) {
      process.stdout.write(
        `${hit.score.toFixed(4)}  ${hit.path}:${hit.start}-${hit.end}\n${hit.preview.split("\n").map((line) => `    ${line}`).join("\n")}\n\n`,
      );
    }
  }
  return 0;
}

if (import.meta.main) {
  void main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      process.stderr.write(`code-search: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    },
  );
}
