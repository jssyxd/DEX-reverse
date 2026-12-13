# DEX-reverse

Find the on-chain wallets whose trading is worth reverse-engineering: long
holds, stable profit, and a rule set a person could follow.

The project reads public APIs, reconstructs each wallet's trading into
positions and trades, computes a behavioural fingerprint, and reports what it
found. Every number is re-derivable from the commands below.

Two chains are covered.

- **Hyperliquid**, perps and HIP-3 builder markets, from the public Info API
  and the public leaderboard file. No key, no registration.
- **Solana**, mainstream assets and tokenised RWA, from Birdeye's data API.
  A free-tier key is enough, and the key is optional for everything else.

## Why it is built this way

The research brief excludes meme coins and prediction markets and targets
mainstream perp books and spot swing trading: enough liquidity to be real,
and enough transparency to be analysed. The screen is therefore a funnel, not
a ranking.

Three decisions shape the code.

**The leaderboard is a lead list, not an answer.** The official leaderboard
ranks accounts by PnL, but it does not distinguish a trader from an account
that holds a position and marks it to market. It is the widest possible net
and nothing more. A wallet that traded this month has to be filtered out of
it before any analysis, or the pipeline spends its time on wallets with no
fills to study.

**A fill is an execution, not a decision.** One taker order that sweeps the
book comes back as dozens of fill records that share one `oid` and one
millisecond. The live case: wallet `0x15a4f009...` returns 2000 fills from
**20 orders**, and the largest of those orders produced 296 fills. Counting
fills calls that wallet a machine with 898 executions a day. Counting orders
calls it what it is, a whale that placed twenty orders in six weeks. Every
rate in this project is therefore counted on orders, and the fills are the
raw material the orders are recovered from.

**The wallet's own numbers must reconcile with the exchange's.** A
reconstruction that does not add up to what the exchange booked is worse than
no reconstruction. `scripts/audit_pnl.py` checks the two against each other,
and the pipeline's `net_pnl` is expected to match the exchange's sum of
`closedPnl` plus fees exactly.

## The pipeline

```
leaderboard (GET stats-data.hyperliquid.xyz/Mainnet/leaderboard, ~38 MB)
    |  screen: profitable, traded recently, traded enough to be a book
    v
candidates
    |  fast screen: one userFills request per wallet
    |  -> orders/day, coins traded, how long ago it last traded
    v
survivors
    |  full pull: userFillsByTime over the window, plus funding
    |  reconstruct: position chain -> episodes -> trades
    |  features: behavioural fingerprint, on orders
    |  classify: bot / human / hybrid, with the evidence
    |  select: the behavioural filter
    v
wallets worth studying
```

The Solana path starts at the other end of the funnel. Birdeye's
`top_traders` ranks the wallets that traded each of a curated list of
mainstream and RWA tokens, the same job the leaderboard does on Hyperliquid,
and `trader/txs/seek_by_time` gives back the per-trade records for one
wallet.

## Commands

```bash
source .env.sh

# the whole funnel, from the leaderboard to a findings table
python -m hlscan.triage --limit 400 --deep 40

# one wallet, in full: PnL curve, behaviour, and the reconciliation
python -m hlscan.report --address 0xADDRESS

# the trading rules behind one wallet
python -m hlscan.strategy --address 0xADDRESS

# check the reconstruction against the exchange's own numbers
python scripts/audit_pnl.py 0xADDRESS

# the findings table
python -m hlscan.findings

# one self-contained HTML page over the analysed wallets
python -m hlscan.cli dashboard --out data/processed --output data/dashboard.html
```

`python -m hlscan.triage --help` lists the knobs. The important ones:
`--limit` (how many leaderboard rows to screen), `--deep` (how many to
analyse fully), `--min-episodes` and `--max-orders-per-day` (the behavioural
floor and ceiling).

## The behavioural filter

A wallet is worth studying when it trades slowly enough to follow, holds long
enough to have a thesis, and made money:

| Filter | Default | Why |
| --- | --- | --- |
| `min_episodes` | 20 | enough activity for the fingerprint to mean something |
| `min_fills` | 50 | enough fills to show a rhythm |
| `min_median_hold_hours` | 2 | scalping cannot be copied |
| `max_median_hold_hours` | 336 | beyond two weeks it is a passive hold |
| `max_orders_per_day` | 400 | market makers run far above this |
| `min_net_pnl` | 0 | the book has to have made money |
| `max_drawdown_ratio` | 0.5 | drawdown against gross profit |
| `min_win_rate` | 0.45 | a third of trades lost is not stable |

The unit of measurement is the **episode**, not the closed round trip. A wallet
that holds one position for weeks completes no round trip inside a 90-day
window, so measuring only the closed trades leaves the holding behaviour of
exactly the wallets this research targets unmeasured, and the wallet is
reported as having no data. An episode is one position's life, closed or not.
Its holding period is exact when the position returned to flat and a lower
bound when it did not, and its booked PnL is real either way because the
exchange books PnL on every partial close. The hold time, the win rate, the
profit factor and the size dispersion are all measured over the episodes.

## What the wallet is scored on

| Feature | Reading |
| --- | --- |
| `orders_per_active_day` | how fast the wallet acted on the days it traded. This is the rate the decisive rule reads. |
| `order_interval_cv` | metronome when near zero, a person improvising when far from it. |
| `order_notional_cv` | a fixed size rule shows up as a flat dispersion. |
| `cloid_ratio` | a client order id means the order came from an API, not from a click. |
| `twap_ratio` | a native TWAP execution, which is a strategy, not a decision. |
| `maker_ratio` | resting on the book rather than taking it. |
| `freq_tier` | UHFT, HFT, MFT or LFT. Only the middle two are worth copying. |
| `median_hold_hours` | hours to days reads as manual, minutes reads as a script. |

`bot_score` and `human_score` are independent. A wallet can be bot-like on
cadence and human-like on holding time, and the verdict says so.

## Verifying a result

The claims in a report are checkable:

```bash
# the PnL the exchange booked, against the reconstruction
python scripts/audit_pnl.py 0xADDRESS
```

The output reconciles the booked `closedPnl` against the reconstructed
trades and the still-open episodes, and the difference must be zero. If it is
not, the reconstruction is wrong and nothing downstream of it can be trusted.

To check a wallet against the exchange's own interface, paste the address into
the Hyperliquid app and compare the fills.

## Layout

```
src/hlscan/
  api.py          the Info API client, and the ordering rules of both endpoints
  orders.py       the fills of a wallet, collapsed back into the orders it placed
  leaderboard.py  the official leaderboard file, and the screen over it
  fastscreen.py   the cheap one-request-per-wallet screen
  lifecycle.py    the position chain, and the trades it reconstructs
  features.py     the behavioural fingerprint
  classify.py     bot / human / hybrid, and the evidence behind the call
  selection.py    the behavioural filter
  strategy.py     the rules behind a wallet's trading
  pipeline.py     the stages, wired together
  report.py       one wallet's report, with its PnL curve
  findings.py     the findings table
  triage.py       the funnel, from the leaderboard to the findings
  birdeye.py      the Birdeye data API client, for the Solana path
  sol.py          the Solana discovery: the token list, the screen, the trades
  dashboard.py    one self-contained HTML page over the analysed wallets
scripts/
  audit_pnl.py    reconcile the reconstruction against the exchange
tests/            the test suite
.field-guide/     what the APIs actually do, and the traps
```

## The field guides

`.field-guide/hyperliquid-api.md` records what the Hyperliquid endpoints
really return, measured rather than assumed: the ordering rules of `userFills`
and `userFillsByTime`, the 2000-row cap, the 500-row funding cap, the
rounding of `startPosition`, and the wallets whose fills the API omits
outright. Read it before changing `api.py` or `lifecycle.py`.

`.field-guide/birdeye-api.md` does the same for Birdeye: the headers, the
60 requests a minute that every key shares, the `time_frame` values, the
response shapes, and the permission wall on `/v1/wallet/tx_list` that makes
`/trader/txs/seek_by_time` the only route to a wallet's swaps.

## Where the credentials live

No key is in this repository, and none is in its history. The keys live in
an `env/` directory on the machine that runs the scanner, and `env/` is not
tracked. See `docs/credentials.md` for the layout and for the Birdeye
endpoints.

## Where this came from

This repository is the fusion of two projects that were built separately.

- **birdEye**, the Hyperliquid scanner, is the trunk. It brings the episode
  measurement, the reconciliation against the exchange, the funding handling,
  the strategy extraction and the test suite.
- **AlphaFlow**, the first version of this repository, contributed the idea
  that counts orders instead of fills, the execution telemetry (`cloid`,
  `twap`, maker share) and the frequency tiering. Its React workbench and
  its parallel TypeScript engine are on the `legacy/alphaflow-ui` branch,
  because a second implementation of the scoring logic drifts from the first
  and there is no way to tell which set of numbers is right.

The birdEye history is not carried over here, because its `birdEye.md` held
credentials in plain text. That history lives on the machine that runs the
scanner.
