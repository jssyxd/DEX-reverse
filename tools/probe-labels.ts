/**
 * Probe what independent labels are obtainable for the traders found in a
 * pool's recent trades.
 */
import { addressMeta, internalTransactions, poolTrades, topPools, walletTransactions } from "./harvest";

const POOLS = ["0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640", "0x8ad599c3a0ff1de082011efddc58f1908eb6e6d8"];

const trades = [];
for (const pool of POOLS) {
  const found = await poolTrades("eth", pool);
  trades.push(...found);
  console.log(`pool ${pool.slice(0, 10)}: ${found.length} trades`);
}

const byWallet = new Map<string, number>();
for (const trade of trades) {
  byWallet.set(trade.wallet, (byWallet.get(trade.wallet) ?? 0) + 1);
}
const ranked = [...byWallet.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
console.log("top traders:", ranked);

for (const [wallet, count] of ranked) {
  const meta = await addressMeta(wallet);
  console.log(`\n=== ${wallet} (${count} pool trades) ===`);
  console.log("  contract:", meta?.isContract, "name:", meta?.name ?? "-", "ens:", meta?.ens ?? "-", "tags:", meta?.tags.join("|") || "-");

  const txs = await walletTransactions(wallet, 20);
  const methods = new Map<string, number>();
  const peers = new Set<string>();
  for (const tx of txs) {
    const key = tx.method ?? "(none)";
    methods.set(key, (methods.get(key) ?? 0) + 1);
    peers.add(tx.to);
  }
  console.log("  tx count:", txs.length, "distinct counterparty:", peers.size);
  console.log("  methods:", [...methods.entries()].map(([m, n]) => `${m}=${n}`).join(" "));
  console.log("  counterparty sample:", [...peers].slice(0, 4).map((p) => p.slice(0, 10)).join(" "));

  const internals = await internalTransactions(wallet, 20);
  const internalPeers = new Set<string>();
  for (const item of internals) {
    if (item.from !== wallet) internalPeers.add(item.from);
    if (item.to !== wallet) internalPeers.add(item.to);
  }
  console.log("  internal tx:", internals.length, "distinct peers:", internalPeers.size);
}
