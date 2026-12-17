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
the chain's explorer, or from the chain's public RPC when the explorer is
behind a challenge. The fetch keeps a cursor, so an interrupted run resumes
where it stopped instead of starting over.

**Classification.** Reads the trades and measures the trading habit: how
regular the gaps are, how consistent the sizes are, how many distinct contract
methods are used, how the gas price behaves, how the trading spreads across the
day. Each measurement that points at a program becomes named evidence in the
verdict.

```
0x5b43...edefd1  bot  confidence 0.86
  - The gaps between trades barely vary (variation 0.87 against a threshold of 2.70).
  - One contract method accounts for 100% of the trades, the shape of a single program.
```

A wallet with too little history is reported as `insufficient` rather than
guessed at.

## Chains

The chains the engine screens live in `src/chains.ts`, which also says how each
chain is reached.

| Chain | Network id |
|---|---|
| Ethereum | `eth` |
| BNB Chain | `bsc` |
| Base | `base` |
| Arbitrum One | `arbitrum` |
| Polygon PoS | `polygon_pos` |
| OP Mainnet | `optimism` |
| Avalanche C-Chain | `avax` |
| ZKsync Era | `zksync` |
| Scroll | `scroll` |
| Linea | `linea` |
| Celo | `celo` |
| Solana | `solana` |

Solana has its own adapter rather than a registry entry: its addresses and
signatures are base58 and its wire model is slots, lamports, and
per-signature transactions, so the shared parsers are chain aware and its
history comes from `src/sources/solana.ts` against
`api.mainnet-beta.solana.com`.

Which source serves which chain, and the failure modes to recognise, are in
[research/chain-coverage.md](research/chain-coverage.md). The short version:
discovery works on every chain through the pool source, history comes from the
chain's explorer when it answers and from the chain's public RPC when it does
not, and the USD price comes from the pool source on every chain.

## Deployment

### The screener

Requires bun. No API key, no paid indexer, one SQLite file. Install and run
from the repository root on Windows or inside WSL.

```bash
bun install
bun run src/cli.ts discover --networks eth --pool-pages 2 --top-n 30
bun run src/cli.ts history 0x5b43453fce04b92e190f391a83136bfbecedefd1
bun run src/cli.ts classify 0x5b43453fce04b92e190f391a83136bfbecedefd1
bun run src/cli.ts pipeline --networks eth --top-n 10
bun run src/cli.ts pipeline --networks base,arbitrum,optimism --top-n 10
bun run src/cli.ts export 0x5b43453fce04b92e190f391a83136bfbecedefd1 --networks eth --out ./exports
```

`pipeline` runs all three stages over the top wallets and prints a verdict per
wallet. `export` writes one wallet's detailed transaction record to
`<out-dir>/<network>__<address>.csv`, one row per token movement. Every command
reads and writes the same database, so a run of one command leaves the next one
with what it needs.


### Recon enrichment (logs → detailed trade records)

The recon pipeline (`tools/recon.ts`) turns stored wallet history into detailed trade
records: native legs, swap side, pairing, USD values from a governed anchor-price
database, fees, decoded methods, dust/spam flags, and human-readable action logs.
After `history`, run `tools/recon.ts requirements` to screen wallets and audit which
historical anchor prices each chain needs before enriching. See
[docs/recon-enrichment.md](docs/recon-enrichment.md) for the workflow and
[docs/audit-gemini-20261217.md](docs/audit-gemini-20261217.md) for the Round 4 audit;
research notes are in [research/recon-enrichment-research.md](research/recon-enrichment-research.md)
and [research/market-history-research.md](research/market-history-research.md).

```bash
bun run tools/recon.ts enrich --network <net> \
  --addresses-file data/recon/<net>/addresses/tier-10.txt \
  --db data/recon/<net>/recon.db --out data/recon/<net> \
  --price-db /home/da/桌面/iflow/database/03_governed_lake/recon_prices/price_bars.sqlite \
  --decode-methods
```

For one raw EVM transaction, decode receipt logs directly (ERC-20 transfers + Uniswap
V2/V3 swaps, same-tx exchange rate):

```bash
bun run tools/receipt.ts --network polygon_pos --tx 0x... --wallet 0x... \
  --decimals 0x3c499c542cef5e3811e1192ce70d8cc03d5c3359=6,0x0d500b1d8e8ef31e21c99d1db9a6444d3adf1270=18
```

`tools/receipt.ts --db <path>` also stores decoded receipt evidence (`swap_evidence`
table; see [docs/receipt-evidence.md](docs/receipt-evidence.md)). `tools/recon.ts ledger`
builds FIFO lots, round-trip episodes (open/close state), realized/unrealized PnL,
unmatched outflows, same-block session summaries, and optional period balances
([docs/recon-ledger.md](docs/recon-ledger.md)). `classify --exclude-non-trading`
keeps airdrop/dust transfers from contaminating bot/human evidence. Side derivation
ranks stablecoins over wrapped/native majors over other canonical majors, so
quote-to-quote swaps still get a direction. Solana token symbols and liquidity can be
cached from Jupiter (`solana-metadata --out <cache.json>`) and passed to
`history --solana-metadata <cache.json>`; fee-payer program ids resolve to DEX labels.

### Public leaderboard sourcing

`tools/leaderboard.ts` ingests public DEX leaderboard/ranking/community address lists
through manifest-driven JSON/HTML adapters or local CSV/JSON exports, dedupes and
scores candidates, and writes `tier-{10,100,1000,2000}.txt` for the recon pipeline.
Social export examples live in `examples/sourcing/` with workflow notes in
[docs/sourcing-social-workflow.md](docs/sourcing-social-workflow.md). See
[docs/sourcing.md](docs/sourcing.md) and the public-source surveys in
[research/leaderboard-synthesis.md](research/leaderboard-synthesis.md):

```bash
bun run tools/leaderboard.ts --manifest config/sourcing-sources.json --out data/sourcing
bun run tools/leaderboard.ts --input data/sourcing/dune-export.csv --config config/sourcing-dune-example.json \
  --out data/sourcing
```

Verify the install:

```bash
bun test          # unit tests
bun x tsc --noEmit
```

The engine has zero runtime npm dependencies. The only dev dependency is
TypeScript.

### The reverse-engineering tools

The surrounding projects from the Related projects section live in WSL under
`/home/da/projects/`. Deploying them, running their keyless smoke tests, and
the resources each one still needs are documented as skills in
[.agents/skills/](.agents/skills/): `strategy-reverse-deploy` and
`rdagent-wsl`. The credential and data survey is in
[research/strategy-reverse-engineering.md](research/strategy-reverse-engineering.md).

RD-Agent factor retrieval uses a local CPU embedding service instead of a
hosted embedding API. `scripts/local-embedding/server.py` serves an
OpenAI-compatible `/v1/embeddings` endpoint with FastEmbed
`Qwen/Qwen3-Embedding-0.6B-Q`; installation and the systemd user unit are in
[scripts/local-embedding/README.md](scripts/local-embedding/README.md).

## Use as a library

```ts
import { ChainHistory, ClassifyStage, DiscoverStage, GeckoTerminal, GeckoTerminalPrice, HistoryStage, Store } from "./src";

const store = Store.open("./dex.db");
const prices = new GeckoTerminalPrice();
const gecko = new GeckoTerminal(prices);
const chainHistory = new ChainHistory(store);

const discover = new DiscoverStage(store, gecko, gecko);
await discover.run({ networks: ["eth", "base"], poolPages: 2, topN: 30 });

const history = new HistoryStage(store, chainHistory, chainHistory, prices);
const classify = new ClassifyStage(store);

for (const candidate of discover.top("base", 10)) {
  await history.run("base", candidate.address, { maxPages: 6 });
  const verdict = classify.run("base", candidate.address);
  console.log(candidate.address, verdict.classification, verdict.confidence);
}
```

## Data sources

| Source | Used for | Limit |
|---|---|---|
| GeckoTerminal v2 | Pool rankings, per-pool trades, and the USD price of a token | Trade pagination is broken upstream. Only one window of 300 trades per pool is reachable. Rate limited. |
| Blockscout v2 | One wallet's transactions and token movements on the chains that have a working instance | 50 records per page. Some chains are behind a Cloudflare challenge. |
| Public RPC | One wallet's token movements when the explorer cannot answer | The free tier wants an address filter and a recent block window. |

Every call goes through one HTTP client that spaces requests per host, backs
off on a 429, and retries a Cloudflare challenge briefly before falling back to
another source.
The per-chain provider ladder, failure classification, and coverage rules are
in [docs/fallback-rules.md](docs/fallback-rules.md).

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

## Related projects

Projects the community uses to reverse-engineer a trading strategy from its
trade record, or to backtest the reconstructed rules. DEX-reverse shares the
first half of that goal: it profiles a wallet's behaviour from its trades and
classifies it as bot or human. These projects go further, from behaviour to a
reproducible rule set.

| Project | What it does | Why it matters here |
|---|---|---|
| [0xArchive Quant](https://github.com/0xArchiveIO/0xarchive-quant) | Pulls a wallet's fills, profiles its style, and scores how much of the book a candidate rule reproduces | Closest sibling: wallet-behaviour profiling with a reproducibility score |
| [Model-Trader](https://github.com/tonbistudio/model-trader) | Distills a trader's words into pass/fail strategy gates and runs a paper trader | The distillation loop maps onto feature-to-rule extraction |
| [RD-Agent](https://github.com/microsoft/RD-Agent) | Microsoft's Research to Hypothesis to Code to Backtest to Feedback loop | Automates the hypothesis validation a rule reverse-engineer needs |
| [hftbacktest](https://github.com/nkaz001/hftbacktest) | High-precision tick and L2/L3 backtesting | For validating reconstructed rules against real market microstructure |
| [NautilusTrader](https://github.com/nautechsystems/nautilus_trader) | Event-driven trading platform with post-trade analysis from fills | The fills-to-round-trip reconstruction layer |
| [vectorbt](https://github.com/polakowo/vectorbt) | Fast parameter scans and match-rate statistics | Measuring how closely a rule reproduces the original trades |

The last three are keyless tools over local data. The first three each need a
credential or a data feed to run end to end; what exactly they need is recorded
in `research/strategy-reverse-engineering.md`.

## Roadmap

What comes next, in the order it should land.

1. **Per-position reconstruction.** The store keeps trades and legs, not
   positions. Rebuild each wallet's position from its legs so holding-time
   distribution, add-to-position rules, and stop or take-profit distance can
   join the feature set. This is the missing half of the strategy fingerprint
   in `research/strategy-reverse-engineering.md`.
2. **Rule-reproduction scoring.** Extend the classifier from a bot-or-human
   label to a rule hypothesis plus a match score, the 0xArchive way: time
   match, direction match, and position-size match against the original
   trades. Turns "bot" into "bot whose entry rule is X".
3. **Held-out validation.** The thresholds are fitted on a labelled set in
   `tools/fit-thresholds.ts`. Add a held-out match-rate metric so a rule that
   reproduces the seen trades but fails out of sample is rejected.
4. **0xArchive live run.** With `OXARCHIVE_API_KEY`, run the live
   `queue-replay` against fresh Hyperliquid and Lighter data instead of the
   bundled fixtures.
5. **Full RD-Agent fin_quant.** With local CPU embeddings (configured in
   `dex-reverse.env`) and a higher DeepSeek rate limit, run the loop past the
   first evolution and read the factors it converges on.
6. **Orderbook backtests.** Feed the `W:/database` governed orderbook Parquet
   through nautilus_trader and hftbacktest to validate reconstructed rules
   against real market microstructure.
7. **Model-Trader distillation.** Feed DEX-reverse's extracted features into
   Model-Trader's pass/fail gates, closing the loop from wallet behaviour to a
   deployable rule set.
