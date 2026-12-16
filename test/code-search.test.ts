import { describe, expect, test } from "bun:test";
import { chunkText, cosineSimilarity, embeddingsUrl } from "../tools/code-search";

describe("code search helpers", () => {
  test("chunks overlapping line windows and keeps line numbers", () => {
    const content = Array.from({ length: 90 }, (_, i) => `line-${i + 1}`).join("\n");
    const chunks = chunkText("src/a.ts", content, 40, 8);
    expect(chunks[0]).toMatchObject({ path: "src/a.ts", start: 1, end: 40 });
    expect(chunks[1]).toMatchObject({ start: 33, end: 72 });
    expect(chunks[chunks.length - 1]?.end).toBe(90);
    expect(chunks.every((chunk) => chunk.text.length > 0)).toBe(true);
  });

  test("computes normalized cosine similarity", () => {
    expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1);
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0);
    expect(cosineSimilarity([0, 0], [1, 0])).toBe(0);
  });

  test("normalizes the local embedding endpoint URL", () => {
    expect(embeddingsUrl("http://127.0.0.1:8018/v1")).toBe(
      "http://127.0.0.1:8018/v1/embeddings",
    );
    expect(embeddingsUrl("http://127.0.0.1:8018/v1/embeddings")).toBe(
      "http://127.0.0.1:8018/v1/embeddings",
    );
  });
});
