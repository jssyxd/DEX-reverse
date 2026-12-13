# dex-reverse

A keyless on-chain wallet screener for DEX activity. It finds candidate wallets
from pool trade flow, reconstructs each wallet's trade history, and judges
whether a person or a program made the trades.

No API key. No paid indexer. One SQLite file.

## What it does

**Discovery.** Reads the busiest pools of a network from GeckoTerminal, then
the recent trades inside them, and ranks the wallets by volume. Every trade is
stored, so the leaderboard is a view over the facts.

**History.** For one wallet, reads its transactions and token movements from
Blockscout and joins them into one row per transaction. The fetch keeps a
cursor, so an interrupted run resumes where it stopped instead of starting
over.

**Classification.** Reads the trades and measures the trading habit: how
regular the gaps are, how consistent the sizes are, how many distinct contract
methods are used, how the gas price behaves, how the trading spreads across the
day. Each measurement that points at a program becomes named evidence in the
verdict.

```
0x5b43...edefd1  bot  confidence 0.86
  - The gaps between trades barely vary (variation 0.09 against a threshold of 0.35).
  - One contract method accounts for 100% of the trades, the shape of a single program.
```

A wallet with too little history is reported as `insufficient` rather than
guessed at.

## Install and run

Requires bun.

```bash
bun install
bun run src/cli.ts discover --networks eth --pool-pages 2 --top-n 30
bun run src/cli.ts history 0x5b43453fce04b92e190f391a83136bfbecedefd1
bun run src/cli.ts classify 0x5b43453fce04b92e190f391a83136bfbecedefd1
bun run src/cli.ts pipeline --networks eth --top-n 10
```

`pipeline` runs all three stages over the top wallets and prints a verdict per
wallet. Every command reads and writes the same database, so a run of one
command leaves the next one with what it needs.

```bash
bun test          # unit tests
bun x tsc --noEmit
```

## Use as a library

```ts
import { Blockscout, ClassifyStage, DiscoverStage, GeckoTerminal, HistoryStage, Store } from "./src";

const store = Store.open("./dex.db");
const gecko = new GeckoTerminal();
const blockscout = new Blockscout();

const discover = new DiscoverStage(store, gecko, gecko);
await discover.run({ networks: ["eth"], poolPages: 2, topN: 30 });

const history = new HistoryStage(store, blockscout, blockscout, blockscout);
const classify = new ClassifyStage(store);

for (const candidate of discover.top("eth", 10)) {
  await history.run("eth", candidate.address, { maxPages: 6 });
  const verdict = classify.run("eth", candidate.address);
  console.log(candidate.address, verdict.classification, verdict.confidence);
}
```

## Data sources

| Source | Used for | Limit |
|---|---|---|
| GeckoTerminal v2 | Pool rankings and per-pool trades | Trade pagination is broken upstream. Only one window of 300 trades per pool is reachable. |
| Blockscout v2 | One wallet's transactions, token movements, and token prices | 50 records per page. Ethereum only for now. |

Both are rate limited. Every call goes through one HTTP client that spaces
requests per host and backs off on a 429.

The design notes, including the verified facts about each source and the
reasoning behind the data model, are in [docs/design.md](docs/design.md).

## Formal model

The per-wallet lifecycle of the pipeline is specified in TLA+ and checked with
TLC. The model proves that a wallet is never classified before its history is
fetched, that a verdict always carries evidence, that the persisted trade count
never decreases, that the cursor never runs ahead of the data, and that a
failed fetch stays resumable.

```bash
export TLA2TOOLS='<path to tla2tools.jar>'
export JAVA='java'
rm -rf model/chart-out
bun C:/Users/da/.agents/skills/statechart/scripts/statechart.ts \
  model/Pipeline.tla --config model/Pipeline.cfg --view model/pipeline-view.ts --out model/chart-out
```

The generated report and chart land in `model/chart-out`.
