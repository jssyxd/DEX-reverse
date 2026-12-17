# Recon ledger: FIFO inventory, realized PnL, and session summaries

`src/recon/ledger.ts` turns stored per-wallet trade facts (`TradeRecord[]`, read
from `Store.listTradesInWindow` or injected in tests) into a deterministic FIFO
ledger. The `tools/recon.ts ledger` command runs it read-only over a recon
database and optionally writes `ledger.jsonl` and `ledger-summary.json`.

## Command

```bash
bun run tools/recon.ts ledger \
  --network <net> \
  --addresses-file data/recon/<net>/addresses/tier-10.txt \
  --db data/recon/<net>/recon.db \
  [--out <dir>] \
  [--since-days 730] \
  [--limit n] [--offset n] \
  [--as-of <unixSec>]
```

- Window: `[now - since-days * 86400, now]`, matching `log` and `requirements`.
- `--as-of <unixSec>` additionally reports point-in-time `periodBalances` at
  that timestamp (from trades inside the window with `blockTimestamp <= asOf`).
- `--out <dir>` writes:
  - `ledger.jsonl` — one JSON `LedgerReport` per wallet, in address-file order.
  - `ledger-summary.json` — aggregate `LedgerSummary` (`summarizeLedger`).
- stdout always prints one summary JSON line:
  `{ command: "ledger", network, wallets, trades, positions, closedPositions,
  openPositions, realizedPnlUsd, unpricedOutflows, unmatchedOutflows,
  skippedLegs, [asOf], [out] }`.
- The database is opened with `bun:sqlite` in `readonly` mode and only queried;
  no tables, rows, WAL, or schema migrations are written. There is no
  `--persist` flag.

## Ordering and identity

- Trades are processed in `blockTimestamp ASC, txHash ASC` order, independent of
  input order; output arrays, token maps, and JSONL lines are deterministic.
- Token identity is by native sentinel or address, never by symbol:
  - native coin: `native:<NATIVE_ASSETS[network].asset>` (e.g. `native:ETH`)
  - EVM token: lowercase contract address
  - Solana token: exact mint
- One report covers one `(network, wallet)` scope. `buildLedger` throws when the
  input holds mixed wallets/networks or when `options.network`/`options.wallet`
  disagrees with a trade, so lots can never cross-match between wallets.
- `canonicalAsset` supplies the optional `asset` price-group hint and
  `isStableToken` supplies `isStable` metadata. Neither turns a missing
  `leg.usdValue` into an invented USD value.

## Accounting rules

### Legs and skipped facts

- A leg with `decimals <= 0` is skipped with reason `unknown_decimals`.
- A leg with `amountBaseUnits <= 0` is skipped with reason `amount_unknown`
  (the store uses zero when a source could not read the amount).
- Skipped legs are kept in `skippedLegs`; they never create inventory.
- Valid dust/spam/partial legs remain facts and are processed like any other leg;
  no synthetic inventory is created for invalid amounts.

### Acquisitions and lots

- FIFO lots record `openedTs`, `txHash`, `blockNumber`, remaining quantity,
  `costBasisUsd`, `avgCostUsd`, and `costSource`.
- `transfer_in`: cost is `leg.usdValue` when present (including explicit `0`,
  `costSource: "provided"`); otherwise `costBasisUsd: null`,
  `costSource: "unknown"`. The ledger does **not** assume a zero cost or a $1
  stable price.
- Paired `swap`:
  - If the outgoing side is fully priced, its USD total is assigned as the
    incoming cost (`costSource: "swap_out_usd"`), even when the incoming legs
    also carry `usdValue` (out USD wins per contract). A single incoming leg
    takes the full total; multiple legs allocate proportionally to provided USD
    when possible, otherwise by remaining total across missing legs.
  - If the outgoing side is unpriced but the incoming side is fully priced, the
    outgoing leg's missing proceeds are implied from the incoming total.
  - Otherwise each leg keeps its own `usdValue` when present; unknown stays
    null.
- `transfer_out`: proceeds are `leg.usdValue` when present; otherwise null.

### Disposals, episodes, and realized PnL

- Outgoing quantities consume FIFO lots. A partial lot splits cost basis
  proportionally; remaining quantity and cost basis stay in the lot.
- A matched disposal records `costBasisUsd`, `proceedsUsd`, `pnlUsd`, `pnlPct`,
  and a reason when PnL is null:
  - `unknown_cost_basis` — consumed inventory had no USD cost.
  - `missing_proceeds_usd` — outgoing leg had no USD proceeds.
- `positions` are zero-to-zero episodes per token:
  - Acquiring from zero inventory opens an episode; matched disposals add to it.
  - Returning remaining quantity to zero closes it with `openTs`, `closeTs`,
    `holdingSeconds`, `quantity`, `costUsd`, `proceedsUsd`, `pnlUsd`, `pnlPct`,
    `matchedLegs`, `matchedTxs`, `status: "closed"`.
  - Remaining episodes are reported with `status: "open"`, `closeTs: null`,
    remaining quantity/cost, and `pnlUnavailableReason` including
    `open_position` (and `unknown_cost_basis` when the remaining lots lack USD).
  - Closed episode `pnlUsd` is null when any matched disposal lacked cost or
    proceeds, with the same reason text.
- `realizedPnl.byToken` and `realizedPnl.total` report only matched disposals.
  A token (or total) with an unpriced outflow or unmatched outflow has
  `pnlUsd: null` and `complete: false` with explicit reasons; known partial sums
  are never presented as complete PnL.
- `unpricedOutflows` lists matched out legs whose PnL is unavailable (missing
  cost and/or proceeds), with reasons.
- `unmatchedOutflows` lists out legs with no acquired inventory (including the
  unmatched remainder of a partially matched leg). Quantity never goes negative
  and the fact is never dropped; `usdValue` is the unmatched remainder's
  proportional proceeds (`proceedsUsd * unmatchedUnits / totalUnits`, null when
  proceeds are unknown), never the full leg's USD.
- `realizedPnl.disposals` lists each matched disposal event.

### Wrap / unwrap

`deriveTradeSemantics` classifies same-underlying in+out transactions (for
example native ETH ↔ WETH) as `wrap_unwrap`. The ledger marks these transactions
as non-trades: they are listed in `nonTradeTrades` with reason
`wrap_unwrap_non_trade`, do not open/close positions, do not consume or create
inventory, and never realize PnL. Their legs still appear in session net token
changes as raw facts. Token-specific inventories are not merged across wrapped
and native addresses by this rule; callers that want merged underlying exposure
should normalize before calling or treat the wrap record explicitly.

### Session summaries

`sessionSummaries` groups trades by `(network, wallet, blockNumber)`:
- `txCount`, `txHashes` (unique transaction hashes in encounter order)
- `firstTs`, `lastTs`
- `netTokenChanges` keyed by deterministic token identity, with signed quantity
  (in positive, out negative) and base units
- `volumeUsd`: sum of known `trade.volumeUsd` values; null if any trade in the
  session had unknown volume.

### Period balances (`--as-of`)

`periodBalances` is empty without `--as-of`. With `asOf`, the ledger replays
trades with `blockTimestamp <= asOf` and reports remaining FIFO inventory per
token: `quantity`, `quantityBaseUnits`, `decimals`, and `markValueUsd`. Mark
value uses the most recent observed per-unit USD from a leg with `usdValue` at or
before `asOf` (`markSource: "last_leg_usd"`); when no USD leg exists it is null
with `markSource: null`. The main positions/lots/etc. fields still cover all
in-window trades.

## Library API

```ts
import {
  buildLedger,
  summarizeLedger,
  renderLedgerJsonl,
  type BuildLedgerOptions,
  type LedgerReport,
  type LedgerSummary,
} from "./src/recon/ledger";

const report = buildLedger(trades, { network: "eth", wallet, asOf: null });
const summary = summarizeLedger([report]);
const jsonl = renderLedgerJsonl([report]);
```

`buildLedger` throws for an invalid negative/non-finite `asOf` or for mixed
`(network, wallet)` trades / mismatched options scope.
