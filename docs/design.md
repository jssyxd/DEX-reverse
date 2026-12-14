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

## Fitting the thresholds

The thresholds are fitted against a labelled set, not chosen from a
description of bot behavior.

**The labels must not come from the features.** A label read from the
trading habit would make the fit agree with itself. The label here comes
from the shape of a wallet's transactions, and the features come from its
trade flow. The two never read the same signal.

**A bot fronts one contract.** Every transaction of a program goes to the
same solver or executor, it approves nothing, and it never moves coin to a
peer, because it has no peers. That is the bot label, and it is read from
the transactions rather than from the trades.

**A person moves coin between addresses of their own.** A person withdraws
to addresses they control, and does it to more than one of them, which
keeps a program that pays its owner out of this class.

**Both frames are needed.** The busiest pools are crowded with programs
and the holders of ordinary tokens are crowded with people. A fit against
either frame alone has one class too small to judge, because a person
trades now and then and a program trades constantly.

**The score is balanced.** Raw accuracy would reward a reading that calls
everything a bot, because in any frame of DEX activity the bots are the
larger class. The score is the mean of the two per-class accuracies, so a
cut that separates nothing scores zero.

**The whole verdict is optimised, not one reading at a time.** A threshold
only means something next to the other thresholds, so the search walks
each threshold in turn and keeps the one that makes the whole verdict most
accurate.

**A reading that cannot separate the classes is reported as such.** A
threshold on a reading that carries no signal is a coin flip dressed as a
rule, and the fit says so rather than presenting it as fitted.

The tools live in `tools/`: `collect.ts` gathers and labels the set,
`optimise.ts` searches the thresholds, `evaluate.ts` judges the whole
classifier, `validate.ts` checks the fit on wallets it never saw, and
`apply-thresholds.ts` writes the result into `src/stages/features.ts` so the
numbers the engine uses are the numbers the fit chose.

### What the fit found

The set holds 318 labelled wallets, of which 208 have enough trades to be
judged: 110 people against 98 programs. On the wallets the fit was shown
the engine reaches 84.1%. On the wallets it was not shown it reaches
80.2%, against 75.5% for the thresholds a person had chosen.

Two readings carry the signal, and the other five do not:

| Reading | Fitted threshold | What it says |
|---|---|---|
| Interval regularity | 2.70 | A program trades at an even rhythm. The measured variation across the gaps of a person's trades is 1.9 to 2.9, and a program's is below 2.7. |
| Method repetition | 0.95 | A program calls one contract method over and over. The busiest method of a program's trades accounts for at least 95% of them, and of a person's for 77% to 98%. |

The other five readings carried no signal once the confound was removed,
and their thresholds are set to zero, which switches them off. A threshold
of zero is not a cut, it is a reading the fit found no signal in.

**The confound that had to be removed first.** The size readings, and the
method reading before it, separated the two classes perfectly, and the
separation was an artifact. A bot trades the tokens that are moving now,
which is exactly what the price feed does not cover, so 43 of 45 bots had
no priced trade at all. A size reading over no priced trades is zero, and
zero means "the sizes were identical". The fit was learning that a wallet
with no price is a program, which is true of this price feed and says
nothing about the wallet.

Three fixes came out of it, and all three are in the engine now:

- A size reading is not taken when fewer than three trades of the wallet
  could be priced, and it reports null rather than zero. The type says
  null, which is a different statement from zero.
- The method spread is measured only over the trades whose method the
  explorer could name. A wallet whose methods are all unknown looks
  perfectly uniform for the wrong reason.
- A reading that could not be taken does not count for or against the
  wallet, and one whose threshold is zero is not used at all.

**The direction of the hour reading was wrong.** The engine asked for a
narrow band of the day, on the reasoning that a person trades in bursts.
The data says the opposite: a program trades around the clock, so it has a
*high* spread across the day, and a person has a low one. The reading was
carrying no signal once the confound was gone, so it is switched off rather
than reversed.

**Both frames were checked separately.** The pools and the holders are
collected differently, so a reading that separated the classes in the whole
set could have been separating the frames instead. Fitted within each
frame alone, the same two readings separate the classes, so what the fit
found is a habit and not a sampling artifact.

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
- The Blockscout host map once covered Ethereum only. It now lists every
  chain whose instance answers, and the chain registry in `src/chains.ts`
  names the public RPC that serves a chain whose explorer is behind a
  challenge or missing. Solana still needs its own adapter, because its
  addresses and signatures are not EVM.

## Next implementation step

Fetch the history of the top ranked wallets from the discovery run and read the
verdicts, checking that a wallet with visibly regular trading comes out as a
bot and one with irregular trading does not.
