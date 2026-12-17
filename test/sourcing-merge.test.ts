import { describe, expect, test } from "bun:test";
import {
  applyFilters,
  mergeCandidates,
  scoreCandidate,
  selectTiers,
  sortMerged,
} from "../src/sourcing/merge";
import type {
  CandidateEvidence,
  MergedCandidate,
  SourceCandidate,
  SourceNetwork,
} from "../src/sourcing/types";

const EVM_A = "0x5b43453fce04b92e190f391a83136bfbecedefd1";
const EVM_B = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const EVM_D = "0x1111111111111111111111111111111111111111";
const SOL_A = "So11111111111111111111111111111111111111112";

function makeCandidate(
  network: SourceNetwork,
  address: string,
  sourceId: string,
  overrides: Partial<SourceCandidate> = {},
): SourceCandidate {
  const verified = overrides.verified ?? false;
  const confidence = overrides.confidence ?? (verified ? 0.8 : 0.5);
  const sourceUrl = overrides.sourceUrl ?? `https://${sourceId}.example.test`;
  const observedAt = overrides.observedAt ?? null;
  const evidence: CandidateEvidence = {
    sourceId,
    sourceUrl,
    verified,
    confidence,
    observedAt,
  };
  const candidate: SourceCandidate = {
    network,
    address,
    sourceId,
    sourceUrl,
    observedAt,
    raw: overrides.raw ?? { sourceId, address },
    confidence,
    verified,
    evidence,
  };
  if (overrides.rank !== undefined) candidate.rank = overrides.rank;
  if (overrides.pnlUsd !== undefined) candidate.pnlUsd = overrides.pnlUsd;
  if (overrides.roiPct !== undefined) candidate.roiPct = overrides.roiPct;
  if (overrides.volumeUsd !== undefined) candidate.volumeUsd = overrides.volumeUsd;
  if (overrides.winRate !== undefined) candidate.winRate = overrides.winRate;
  if (overrides.tradeCount !== undefined) candidate.tradeCount = overrides.tradeCount;
  if (overrides.label !== undefined) candidate.label = overrides.label;
  return candidate;
}

function mergedFor(
  merged: MergedCandidate[],
  canonicalId: string,
): MergedCandidate {
  const found = merged.find((candidate) => candidate.canonicalId === canonicalId);
  if (found === undefined) throw new Error(`missing merged candidate ${canonicalId}`);
  return found;
}

describe("mergeCandidates", () => {
  test("dedupes by (network, address), keeps best field values, and never sums metrics", () => {
    const a1 = makeCandidate("eth", EVM_A, "a", {
      pnlUsd: 1000,
      volumeUsd: 5000,
      rank: 50,
      label: "alpha",
      observedAt: 1700000000,
    });
    const a2 = makeCandidate("eth", EVM_A, "a", {
      pnlUsd: 2000,
      volumeUsd: 2000,
      rank: 80,
      label: "alpha2",
      observedAt: 1700000100,
      raw: { sourceId: "a", pnl: 2000 },
    });
    const b = makeCandidate("eth", EVM_A, "b", {
      pnlUsd: 200,
      volumeUsd: 9000,
      rank: 10,
      roiPct: 120,
      tradeCount: 30,
      label: "beta",
      verified: true,
      confidence: 0.8,
      observedAt: "2026-01-01T00:00:00.000Z",
    });
    const c = makeCandidate("bsc", EVM_A, "c", { pnlUsd: 5000 });
    const d = makeCandidate("unknown", EVM_A, "d", { pnlUsd: 400 });

    const merged = mergeCandidates([b, a1, c, a2, d]);
    expect(merged).toHaveLength(3);

    const eth = mergedFor(merged, `eth:${EVM_A}`);
    expect(eth.sourceIds).toEqual(["a", "b"]);
    expect(eth.sourceCount).toBe(2);
    expect(eth.sources.map((source) => source.sourceId)).toEqual(["a", "b"]);
    expect(eth.sources[0]!.observedAt).toBe(1700000100);
    expect(eth.sources[1]!.verified).toBe(true);
    expect(eth.pnlUsd).toBe(2000); // max, never 1000+2000+200
    expect(eth.volumeUsd).toBe(9000); // max, never summed
    expect(eth.rank).toBe(10); // min rank = best
    expect(eth.roiPct).toBe(120);
    expect(eth.tradeCount).toBe(30);
    expect(eth.label).toBe("beta"); // verified source wins label
    expect(eth.verified).toBe(true);
    expect(eth.confidence).toBe(0.8);
    expect(eth.observedAt).toBe("2026-01-01T00:00:00.000Z");
    expect(eth.raw).toEqual([
      { sourceId: "a", raw: { sourceId: "a", pnl: 2000 } },
      { sourceId: "b", raw: { sourceId: "b", address: EVM_A } },
    ]);

    const bsc = mergedFor(merged, `bsc:${EVM_A}`);
    expect(bsc.pnlUsd).toBe(5000);
    expect(bsc.sourceIds).toEqual(["c"]);
    expect(bsc.rank).toBeUndefined();

    const unknown = mergedFor(merged, `unknown:${EVM_A}`);
    expect(unknown.pnlUsd).toBe(400);
    expect(unknown.sourceIds).toEqual(["d"]);
  });

  test("is deterministic regardless of input order", () => {
    const candidates = [
      makeCandidate("eth", EVM_A, "a", { pnlUsd: 1000, rank: 5 }),
      makeCandidate("eth", EVM_A, "b", { pnlUsd: 500, volumeUsd: 9000, verified: true }),
      makeCandidate("bsc", EVM_B, "c", { pnlUsd: 5000 }),
      makeCandidate("solana", SOL_A, "d", { tradeCount: 12 }),
    ];
    const forward = mergeCandidates(candidates);
    const reverse = mergeCandidates([...candidates].reverse());
    expect(JSON.stringify(reverse)).toBe(JSON.stringify(forward));
    for (let index = 1; index < forward.length; index++) {
      const previous = forward[index - 1]!;
      const current = forward[index]!;
      const ordered =
        previous.score > current.score ||
        (previous.score === current.score &&
          (previous.network < current.network ||
            (previous.network === current.network && previous.address <= current.address)));
      expect(ordered).toBe(true);
    }
  });
});

describe("scoreCandidate", () => {
  test("uses documented weights with missing metrics at the neutral midpoint", () => {
    expect(scoreCandidate({ sourceCount: 0 })).toBe(42.5);
    expect(scoreCandidate({ sourceCount: 1 })).toBe(47.5);
    expect(scoreCandidate({ sourceCount: 2 })).toBe(52.5);
    expect(scoreCandidate({ sourceCount: 3 })).toBe(57.5);
    expect(scoreCandidate({ sourceCount: 9 })).toBe(57.5);
    expect(scoreCandidate({ sourceCount: 2, rank: 100 })).toBe(52.5);
    expect(
      scoreCandidate({
        sourceCount: 3,
        pnlUsd: 1_000_000,
        roiPct: 200,
        volumeUsd: 10_000_000,
        winRate: 1,
        rank: 1,
      }),
    ).toBe(100);
    expect(
      scoreCandidate({
        sourceCount: 99,
        pnlUsd: 1e12,
        roiPct: 10_000,
        volumeUsd: 1e15,
        winRate: 1,
        rank: 1,
      }),
    ).toBe(100);
  });

  test("clamps negative metrics to zero and rank to the 1..10000 decade window", () => {
    expect(
      scoreCandidate({
        sourceCount: 4,
        pnlUsd: -100,
        roiPct: -5,
        volumeUsd: 0,
        winRate: 0,
        rank: 10_000,
      }),
    ).toBe(15);
    expect(scoreCandidate({ sourceCount: 1, rank: 10 })).toBe(51.25);
    expect(scoreCandidate({ sourceCount: 1, rank: 1000 })).toBe(43.75);
    expect(scoreCandidate({ sourceCount: 1, rank: 20000 })).toBe(40);
  });
});

describe("selectTiers", () => {
  test("writes canonical ids in score-desc, network-asc, address-asc order", () => {
    const addresses = Array.from({ length: 12 }, (_, index) =>
      `0x${(index + 1).toString(16).padStart(40, "0")}`,
    );
    const candidates = addresses.map((address, index) =>
      makeCandidate("eth", address, "src", { pnlUsd: 1000 - index }),
    );
    const merged = mergeCandidates(candidates);
    const tiers = selectTiers(merged);
    expect(tiers["tier-10"]).toHaveLength(10);
    expect(tiers["tier-100"]).toHaveLength(12);
    expect(tiers["tier-1000"]).toHaveLength(12);
    expect(tiers["tier-2000"]).toHaveLength(12);
    expect(tiers["tier-10"]).toEqual(
      addresses.slice(0, 10).map((address) => `eth:${address}`),
    );
    expect(selectTiers([...merged].reverse())).toEqual(tiers);
  });

  test("breaks score ties by network then address and keeps same address on distinct chains", () => {
    const sameScore = { tradeCount: 5 };
    const candidates = [
      makeCandidate("eth", EVM_B, "s", sameScore),
      makeCandidate("bsc", EVM_B, "s", sameScore),
      makeCandidate("eth", EVM_A, "s", sameScore),
      makeCandidate("solana", SOL_A, "s", sameScore),
    ];
    const merged = mergeCandidates(candidates);
    expect(merged).toHaveLength(4);
    expect(sortMerged(merged).map((candidate) => candidate.canonicalId)).toEqual([
      `bsc:${EVM_B}`,
      `eth:${EVM_A}`,
      `eth:${EVM_B}`,
      `solana:${SOL_A}`,
    ]);
    expect(selectTiers(merged)["tier-10"]).toEqual([
      `bsc:${EVM_B}`,
      `eth:${EVM_A}`,
      `eth:${EVM_B}`,
      `solana:${SOL_A}`,
    ]);
  });
});

describe("applyFilters", () => {
  const a1 = makeCandidate("eth", EVM_A, "a1", {
    pnlUsd: 500_000,
    roiPct: 100,
    volumeUsd: 2_000_000,
    winRate: 0.6,
    tradeCount: 100,
    rank: 10,
    verified: true,
    confidence: 0.8,
  });
  const a2 = makeCandidate("eth", EVM_A, "a2", { verified: true, confidence: 0.8 });
  const b = makeCandidate("solana", SOL_A, "b", {
    pnlUsd: 1000,
    volumeUsd: 100,
    tradeCount: 5,
  });
  const c = makeCandidate("eth", EVM_B, "c", {});
  const d = makeCandidate("bsc", EVM_D, "d", {
    pnlUsd: 10_000,
    volumeUsd: 5_000_000,
    tradeCount: 50,
    verified: true,
  });
  const merged = mergeCandidates([a1, a2, b, c, d]);
  const A = mergedFor(merged, `eth:${EVM_A}`);
  const C = mergedFor(merged, `eth:${EVM_B}`);
  const D = mergedFor(merged, `bsc:${EVM_D}`);

  test("scores the fixture as expected before filtering", () => {
    expect(A.score).toBe(53.25);
    expect(C.score).toBe(47.5);
    expect(merged[0]!.canonicalId).toBe(`eth:${EVM_A}`);
  });

  test("filters by network, thresholds, and verified evidence", () => {
    const ids = (list: MergedCandidate[]) => list.map((candidate) => candidate.canonicalId);

    expect(ids(applyFilters(merged, { networks: ["eth", "unknown"] }))).toEqual([
      `eth:${EVM_A}`,
      `eth:${EVM_B}`,
    ]);
    expect(ids(applyFilters(merged, { minPnlUsd: 5000 }))).toEqual([
      `eth:${EVM_A}`,
      `bsc:${EVM_D}`,
    ]);
    expect(ids(applyFilters(merged, { minVolumeUsd: 1_000_000 }))).toEqual([
      `eth:${EVM_A}`,
      `bsc:${EVM_D}`,
    ]);
    expect(ids(applyFilters(merged, { minTrades: 50 }))).toEqual([
      `eth:${EVM_A}`,
      `bsc:${EVM_D}`,
    ]);
    expect(ids(applyFilters(merged, { requireVerified: true }))).toEqual([
      `eth:${EVM_A}`,
      `bsc:${EVM_D}`,
    ]);
    expect(ids(applyFilters(merged, { minScore: A.score }))).toEqual([`eth:${EVM_A}`]);
    expect(
      ids(
        applyFilters(merged, {
          networks: ["eth"],
          minTrades: 50,
          requireVerified: true,
        }),
      ),
    ).toEqual([`eth:${EVM_A}`]);
    expect(applyFilters(merged, { minPnlUsd: 0 }).some((candidate) => candidate.canonicalId === `eth:${EVM_B}`)).toBe(false);
    expect(D.verified).toBe(true);
    expect(C.verified).toBe(false);
  });
});
