import { readFileSync, writeFileSync } from "node:fs";
import { labelFromStructure } from "./relabel";

const path = "tools/labelled-wallets.json";
const data = JSON.parse(readFileSync(path, "utf8")) as any;
const kept: any[] = [];
const dropped: any[] = [];
for (const wallet of data.wallets) {
  const judgement = labelFromStructure(wallet.structure);
  if (!judgement) { dropped.push(wallet); continue; }
  kept.push({ ...wallet, label: judgement.label, reason: judgement.reason });
}
const bots = kept.filter((w) => w.label === "bot").length;
const humans = kept.length - bots;
console.log(`kept ${kept.length}, dropped ${dropped.length}`);
console.log(`  bots ${bots}, humans ${humans}`);
const judged = kept.filter((w) => w.features.tradeCount >= 12);
console.log(`  judgeable: ${judged.length} (bots ${judged.filter((w) => w.label === "bot").length}, humans ${judged.filter((w) => w.label === "human").length})`);
writeFileSync(path, JSON.stringify({ ...data, wallets: kept }, null, 2));
console.log(`rewrote ${path}`);
