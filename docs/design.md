# Design

## Problem

Screen wallets on a decentralized exchange for the trading habit behind them, and
tell a person from a program, using only free public endpoints. No API key may be
required, because a key is a thing a user has to obtain before the tool works at
all.

Three stages, in order. Discovery finds candidate wallets at scale and ranks
them. History fetches every trade of one wallet. Classification reads those
trades and produces a verdict with named evidence.

The environment shapes the design more than usual. The two usable sources are
GeckoTerminal, which knows which wallets traded in which pool and how much, and
Blockscout, which knows one wallet's own transactions and token movements. They
overlap only partially, they report the same swap differently, and each has a
limit that silently truncates results if ignored.

## Verified facts about the sources

These were established by calling the live APIs, not read from documentation.

| Fact | Consequence |
|---|---|
| GeckoTerminal trades pagination is broken. Pages 1, 2, and 3 return the same 300 records. | The adapter returns `next: null` after one window. A caller must not believe it can walk deeper. |
| GeckoTerminal pool identifiers are not always addresses. Some are 32-byte ids, some are `0x…-0x…` strings. | A pool is an opaque key, not an `Address`. The type would have rejected real data. |
| GeckoTerminal trades carry no token decimals. | Decimals stay 0, meaning unknown, rather than a guessed value. |
| Blockscout address-level token transfers show only the wallet's own legs, and for a wallet whose trade routes through a helper contract, sometimes only one leg of the transaction. | A leg is identified by transaction, direction, and token, and a trade is judged `paired`, `partial`, or `unknown` rather than assumed complete. |
| Blockscout pagination works. `next_page_params` carries `index` and `block_number`, and six pages reached eight months of history for one wallet. | The history fetch is resumable, with a cursor persisted per wallet and stream. |
| Blockscout `/api/v2/tokens/{token}` returns `exchange_rate` and `decimals`. | USD value needs no price feed and no key. |
| GeckoTerminal's free tier allows a burst of about three calls and then refuses for roughly twenty seconds. Its 429 carries no Retry-After header. | Every source call goes through one HTTP client that paces calls per host, closes the host for twenty seconds after a 429, and never lets one failed pool end a discovery run. |
| Blockscout's address transaction list only names the transactions where the wallet is the sender or the recipient. | A token arriving from a contract has no parent there, so the history stage stores the parent transaction along with the movement. |
| A wallet whose trades route through a helper contract shows only one-sided movements at the wallet level. | The pool source reports both sides of the swap, and both are stored, so the trade is paired. |
| A transaction the wallet sent that moved no value for it, such as an approval, is not a trade. | Only value-moving transactions count toward the habit. |

## Usage

The library is three stages over one SQLite file. The CLI is a thin shell.

```ts
import { Blockscout, ClassifyStage, DiscoverStage, GeckoTerminal, Store } from "./src";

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
  console.log(candidate.address, verdict.classification, verdict.evidence);
}
```

```bash
bun run src/cli.ts discover --networks eth --pool-pages 2 --top-n 30
bun run src/cli.ts history 0x5b43453fce04b92e190f391a83136bfbecedefd1
bun run src/cli.ts classify 0x5b43453fce04b92e190f391a83136bfbecedefd1
bun run src/cli.ts pipeline --networks eth --top-n 10
```

## Shape

**Facts first, everything else derived.** `trades` and `trade_legs` hold what
happened on chain. `candidates` is rebuilt from those facts by a single SQL
statement, so running discovery twice produces the same table as running it
once. A counter that accumulates is a counter that double counts on the second
run.

**One writer, natural keys everywhere.** The store owns every table. A trade is
keyed by network, wallet, and transaction hash. A leg is keyed by network,
wallet, transaction hash, direction, and token. Two sources describing the same
swap therefore merge into one row instead of two rows that double count the
volume. The second source fills in the fields the first left empty and never
overwrites what is already known.

**Ports at the boundary.** `src/sources/ports.ts` declares what a source must
provide. The stage code never sees a wire field. Parsing lives in the adapter
and produces domain types.

**A verdict always carries evidence.** `Verdict.evidence` is a nonempty tuple
type, so a verdict without a reason does not type-check. A wallet with too
little history gets `insufficient`, which is an honest answer rather than a
forced choice between two labels.

**Idempotent fetch.** Each wallet stream keeps a cursor in the `cursors` table,
advanced only after the page it describes is written. A crash re-fetches one
page, and the natural keys absorb the repeat.

**A verdict is a reading, not a vote.** Each dimension of the wallet's
behavior produces a reading with a severity, and the worst reading decides
the verdict. That matters because one impossible observation, such as six
hundred trades in a day, convicts on its own, while a scatter of weak
readings does not. The evidence names the readings that support the verdict
and the strongest reading against it.

**The habit is measured over swaps.** A transaction where the wallet both
sent and received a token is a swap. A one-sided movement is a transfer, and
mixing transfers into the gaps between trades would make the rhythm
unreadable.

## Tradeoffs accepted

- We accept a shallow history for wallets whose trades GeckoTerminal cannot
  page through, in exchange for no key and no paid indexer.
- We accept `partial` pairing for wallets that route through a helper
  contract, in exchange for never inventing a leg that the chain did not show.
- We accept `insufficient` as a third outcome, in exchange for never guessing
  at a two-trade wallet.
- We accept the thresholds in `src/stages/features.ts` being a defensible
  starting point rather than a fitted model, in exchange for a verdict that can
  be explained line by line.

## Alternatives considered

**A generic event ledger with pure folds over it.** Every source emits one
canonical event type and the three stages are folds. It was the stronger of the
two designs considered in parallel, because identity and dedup live in one
place and a third source costs one adapter. It lost because the sources here do
not describe the same facts at the same granularity. GeckoTerminal reports a
swap as one trade with a volume, Blockscout reports token movements, and
forcing both into one event type either loses the swap-level view or the
movement-level view. The trade-plus-legs model keeps both without a lossy
union.

**Per-stage databases with separate upserts.** Simpler to read, and the stage
boundaries are real. It loses because the same swap arrives from two sources
and two independent dedup policies disagree about what a duplicate is. One
store with one key settles it.

**Reading the wallet's swaps from per-transaction lookups only.** The
per-transaction endpoint shows every leg of a transaction, so pairing would
always be exact. It loses because it costs one request per transaction, and
Blockscout answers roughly a request every 150 milliseconds, which turns a
300-trade wallet into a minute of waiting.

## Open questions and risks

- Should the thresholds be fitted against a labelled set of known bots and known
  traders, rather than chosen from published descriptions of bot behavior?
- Should a wallet that appears in one pool with one trade be excluded before
  ranking, to keep the leaderboard full of wallets worth screening?
- The Blockscout host map covers Ethereum only. Base has a host but answered
  with an interstitial page; other chains need a different explorer. Is one
  chain enough for the first use, or should a second be wired?

## Next implementation step

Fetch the history of the top ranked wallets from the discovery run and read the
verdicts, checking that a wallet with visibly regular trading comes out as a
bot and one with irregular trading does not.
