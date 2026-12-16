import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store/store";
import { collectStrategies, groupStrategies } from "../tools/export-strategies";

describe("export strategies", () => {
  test("keeps high-confidence bot hypotheses with match rates", () => {
    const dir = mkdtempSync(join(tmpdir(), "dex-strategies-"));
    const path = join(dir, "recon.db");
    const store = Store.open(path);
    store.db.run(
      `INSERT INTO verdicts (network, address, classification, confidence, features_json, evidence_json, rule_hypotheses_json, computed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        "optimism",
        "0x7c40c792f3000000000000000000000000000001",
        "bot",
        0.95,
        JSON.stringify({ tradeCount: 40, methodDiversity: 1 }),
        "[]",
        JSON.stringify([
          { rule: "Call one contract method for nearly every trade", matchRate: 1, kind: "method-repetition" },
        ]),
        1,
      ],
    );
    store.db.run(
      `INSERT INTO verdicts (network, address, classification, confidence, features_json, evidence_json, rule_hypotheses_json, computed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        "optimism",
        "0x7c40c792f3000000000000000000000000000002",
        "bot",
        0.5,
        "{}",
        "[]",
        JSON.stringify([{ rule: "Trade a fixed position size", matchRate: 1, kind: "size-concentration" }]),
        1,
      ],
    );
    store.db.run(
      `INSERT INTO verdicts (network, address, classification, confidence, features_json, evidence_json, rule_hypotheses_json, computed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        "optimism",
        "0x7c40c792f3000000000000000000000000000003",
        "human",
        1,
        "{}",
        "[]",
        JSON.stringify([{ rule: "Trade only in a fixed part of the day", matchRate: 0.9, kind: "hour-spread" }]),
        1,
      ],
    );
    store.close();

    try {
      const result = collectStrategies(path, 0.8);
      expect(result.candidates).toHaveLength(1);
      expect(result.candidates[0]).toMatchObject({
        address: "0x7c40c792f3000000000000000000000000000001",
        confidence: 0.95,
        rule: "Call one contract method for nearly every trade",
        matchRate: 1,
      });
      expect(result.candidates[0]?.features.methodDiversity).toBe(1);
      const groups = groupStrategies(result.candidates);
      expect(groups).toHaveLength(1);
      expect(groups[0]?.meanMatchRate).toBe(1);
      expect(groups[0]?.count).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
