"""Reconstruct closed round-trip trades from raw Hyperliquid fills.

Every behavioural fingerprint this scanner computes is about *trades*: how
long a position was held, how it was scaled in and out, what it made. The
exchange only hands out fills, so this module is the bridge.

The position chain
------------------
The API reports, on every fill, the position the account held *before* that
fill (`Fill.start_position`). Walking a coin's fills in timeline order
therefore reproduces the position at every step::

    position_after(fill) = fill.start_position + fill.delta

and consecutive fills of the same coin must agree::

    next.start_position == prev.start_position + prev.delta

Verified against 7028 consecutive same-coin fill pairs on four real addresses
with zero mismatches (see `.field-guide/hyperliquid-api.md`).

Inside one millisecond the API's row order is not chronological (it is
newest-first) and the `tid` tie-break does not repair it, so a caller that
sorts by `(time, tid)` hands us same-millisecond runs in the wrong order.
The chain is the only authority for that order: this module re-orders a
same-millisecond run to the order the chain implies. A run that *no* ordering
can satisfy means a fill is missing, which is a chain gap.

What a trade is
---------------
A trade is one directional episode: the position leaves flat, grows (adds),
shrinks (closes) and returns to flat. A direction flip (`Long > Short` /
`Short > Long`) closes the episode and opens the next one in the opposite
direction, so the two never share a trade.

An episode that is still open when the data ends is *not* a trade: it never
returned to flat, so it is not a closed round trip. An episode that was
already open when the data begins is reconstructed from the position the API
reports on the first fill; its opening price is recovered from the exchange's
own PnL accounting (see `_Episode._resolve_entry`) and its opening time is
the first observable fill, which is a lower bound.

A trade owns its fills. Every trade carries the ids of the fills it was
built from (`Trade.fill_tids`), because a trade is a run of fills and not a
time window: the previous trade's closing fill can share the millisecond of
this trade's opening fill. A consumer that rebuilds the trade from
`open_time`/`close_time` alone picks up that foreign fill.

Limitations, stated up front
----------------------------
* `mfe` / `mae` are computed from the account's own fill prices. Price paths
  that produced no fill are invisible, so they are approximations. Both are
  magnitudes: `mfe` is the largest gain seen in those prices, `mae` the
  largest loss, and neither is negative.
* The entry price recovered from a closing fill inherits the API's
  five-significant-digit price rounding, a relative error of ~1e-5.
* An episode carried into the window has an opening time that is only a lower
  bound, so its `hold_seconds` is a lower bound too.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass, field

from .types import Episode, Fill, Trade

__all__ = ["LifecycleReport", "reconstruct", "reconstruct_trades"]

#: The API reports positions with micro-unit precision and the verified
#: position chain holds to this absolute tolerance.
_POSITION_EPS = 1e-6

#: Relative tolerance for the position chain. The API rounds `startPosition`
#: to about five significant digits, so the reported value of a large position
#: differs from the exact one by far more than `_POSITION_EPS`.
_POSITION_REL_EPS = 1e-4


@dataclass(frozen=True, slots=True)
class LifecycleReport:
    """Everything one reconstruction pass produced.

    `trades` are the closed round trips, in chronological order. `gaps`
    describes the coins whose fill chain broke, one message per break.
    `skipped_fills` counts the fills that could not be placed in any position
    chain at all (spot conversions, whose `delta` is zero).

    `open_pnl` is the PnL the exchange already booked on the episodes that
    were still open when the data ended. A partial close books PnL at once,
    so an episode that never returned to flat still carries realised money.
    That money is not a closed round trip, so it is reported apart from
    `trades` and added back when the wallet's total is computed.
    """

    trades: tuple[Trade, ...]
    gaps: tuple[str, ...]
    skipped_fills: int
    open_pnl: float = 0.0
    open_fees: float = 0.0
    #: One record per position episode, closed or still open. The episode is
    #: the unit that says how long a book was held and what each position
    #: made; a closed round trip alone misses every position that had not
    #: returned to flat by the end of the window.
    episodes: tuple[Episode, ...] = ()
    #: The number of position episodes, open or closed. A long-horizon wallet
    #: holds one position for weeks, so it completes very few round trips in
    #: a window while running many episodes. Counting only the closed ones
    #: would understate how much the wallet actually did.
    n_episodes: int = 0


def reconstruct_trades(fills: Sequence[Fill]) -> list[Trade]:
    """The closed round trips in `fills`, chronologically.

    See `reconstruct` for the gaps and the skipped fills.
    """
    return list(reconstruct(fills).trades)


def reconstruct(fills: Sequence[Fill]) -> LifecycleReport:
    """Reconstruct every closed round trip in `fills`.

    `fills` must be in ascending timeline order; the caller owns the sort.
    Fills whose `delta` is zero (spot conversions) move no perp position and
    are counted in `skipped_fills` instead.

    The chain of a coin is followed until it breaks. A break means a fill is
    missing, so the reconstruction of that coin stops there and the break is
    described in `gaps`; nothing is reported that crosses a break.
    """
    by_coin: dict[str, list[Fill]] = {}
    skipped = 0
    for f in fills:
        if f.delta == 0.0:
            skipped += 1
            continue
        by_coin.setdefault(f.coin, []).append(f)

    trades: list[Trade] = []
    episodes: list[Episode] = []
    gaps: list[str] = []
    open_pnl = 0.0
    open_fees = 0.0
    n_episodes = 0
    for coin in sorted(by_coin):
        (
            coin_trades,
            coin_gaps,
            coin_open_pnl,
            coin_open_fees,
            coin_episodes,
            coin_episode_records,
        ) = _reconstruct_coin(coin, by_coin[coin])
        trades.extend(coin_trades)
        episodes.extend(coin_episode_records)
        gaps.extend(coin_gaps)
        open_pnl += coin_open_pnl
        open_fees += coin_open_fees
        n_episodes += coin_episodes

    trades.sort(key=lambda t: (t.open_time, t.close_time, t.coin))
    episodes.sort(key=lambda e: (e.open_time, e.close_time or e.open_time, e.coin))
    return LifecycleReport(
        trades=tuple(trades),
        episodes=tuple(episodes),
        gaps=tuple(gaps),
        skipped_fills=skipped,
        open_pnl=open_pnl,
        open_fees=open_fees,
        n_episodes=n_episodes,
    )


# ---------------------------------------------------------------------------
# per coin reconstruction
# ---------------------------------------------------------------------------


@dataclass(slots=True)
class _Episode:
    """One directional position episode of a single coin.

    `side` is +1 for a long and -1 for a short. `position_size` is the size
    currently open, `max_size` the largest size the episode reached.
    `entry` is the size-weighted average entry price of the opening fills.
    """

    coin: str
    side: int
    open_time: int
    entry: float = 0.0
    entry_known: bool = False
    position_size: float = 0.0
    max_size: float = 0.0
    closed_size: float = 0.0
    close_notional: float = 0.0
    pnl: float = 0.0
    fees: float = 0.0
    close_time: int = 0
    fills: list[Fill] = field(default_factory=list)
    prices: list[float] = field(default_factory=list)

    def open(self, size: float, price: float) -> None:
        """Grow the position by `size`, filled at `price`."""
        if not self.entry_known:
            if self.position_size <= 0.0:
                # The very first opening fill fixes the entry price.
                self.entry = price
                self.entry_known = True
            # Otherwise the entry belongs to a position that was already open
            # before this window; a closing fill reveals the average later.
        else:
            total = self.position_size + size
            self.entry = (self.position_size * self.entry + size * price) / total
        self.position_size += size
        self.max_size = max(self.max_size, self.position_size)

    def close(self, size: float, price: float, closed_pnl: float, time: int) -> None:
        """Shrink the position by `size`, filled at `price`."""
        self._resolve_entry(price, closed_pnl, size)
        self.position_size -= size
        self.closed_size += size
        self.close_notional += size * price
        self.pnl += closed_pnl
        self.close_time = time

    def _resolve_entry(self, price: float, closed_pnl: float, size: float) -> None:
        """Recover the average entry price from the exchange's own PnL.

        Hyperliquid books `closed_pnl` against the position's average entry
        price, so a closing fill states that average exactly:

            long:  closed_pnl = (price - entry) * size
            short: closed_pnl = (entry - price) * size

        A partial close does not move the average entry, so the value stays
        valid for the remaining position.
        """
        if self.entry_known or size <= 0.0:
            return
        self.entry = price - closed_pnl / size if self.side > 0 else price + closed_pnl / size
        self.entry_known = True

    def add_fill(self, fill: Fill) -> None:
        self.fills.append(fill)
        self.prices.append(fill.px)
        self.fees += fill.fee

    def fill_tids(self) -> tuple[int, ...]:
        """The ids of the fills this episode owns, in timeline order."""
        return tuple(fill.tid for fill in self.fills)

    def to_episode(self, *, closed: bool) -> Episode:
        """The episode as a record, whether or not it returned to flat.

        An open episode has no close time, so its holding period is unknown.
        Its booked PnL is real all the same: the exchange books PnL on every
        partial close.
        """
        return Episode(
            coin=self.coin,
            side="long" if self.side > 0 else "short",
            open_time=self.open_time,
            close_time=self.close_time if closed else None,
            open_px=self.entry,
            pnl=self.pnl,
            fees=self.fees,
            max_size=self.max_size,
            fill_tids=self.fill_tids(),
            n_fills=len(self.fills),
        )

    def to_trade(self) -> Trade:
        open_px = self.entry
        close_px = self.close_notional / self.closed_size if self.closed_size else 0.0
        mfe = 0.0
        mae = 0.0
        for price in self.prices:
            excursion = (
                (price - open_px) * self.max_size
                if self.side > 0
                else (open_px - price) * self.max_size
            )
            mfe = max(mfe, excursion)
            mae = max(mae, -excursion)
        return Trade(
            coin=self.coin,
            side="long" if self.side > 0 else "short",
            open_time=self.open_time,
            close_time=self.close_time,
            open_px=open_px,
            close_px=close_px,
            size=self.max_size,
            closed_size=self.closed_size,
            pnl=self.pnl,
            fees=self.fees,
            hold_seconds=(self.close_time - self.open_time) / 1000.0,
            n_fills=len(self.fills),
            mfe=mfe,
            mae=mae,
            fill_tids=self.fill_tids(),
        )


def _reconstruct_coin(
    coin: str, fills: list[Fill]
) -> tuple[list[Trade], list[str], float, float, int, list[Episode]]:
    """Reconstruct the trades of one coin.

    Returns the closed trades, the gaps, the PnL and fees that the exchange
    booked on the episode still open when the data ended, the number of
    position episodes seen, and one record per episode, closed or not.
    """
    ordered, gap = _chain_order(coin, fills)
    gaps = [gap] if gap else []

    trades: list[Trade] = []
    episodes: list[Episode] = []
    episode: _Episode | None = None
    n_episodes = 0
    for index, f in enumerate(ordered):
        before = f.start_position
        # The position after a fill is the position the API reports on the
        # next fill of the same coin; only the last fill has to be computed.
        after = ordered[index + 1].start_position if index + 1 < len(ordered) else before + f.delta
        if abs(before) <= _POSITION_EPS:
            if f.closed_pnl != 0.0:
                # The exchange books PnL when it closes a position, and there
                # is no position to close here. The chain and the fill
                # disagree, so stop rather than drop the booked PnL.
                gaps.append(
                    f"{coin}: chain gap at t={f.time}: the fill books "
                    f"{f.closed_pnl:.6f} but the position was flat; the "
                    f"position chain and the fill disagree, reconstruction of "
                    f"{coin} stops here"
                )
                break
            # Flat: the position leaves flat, a new episode starts.
            episode = _Episode(coin=coin, side=1 if after > 0 else -1, open_time=f.time)
            episode.open(abs(after), f.px)
            episode.add_fill(f)
            n_episodes += 1
            continue

        if episode is None:
            # The position was already open when this window began.
            episode = _Episode(coin=coin, side=1 if before > 0 else -1, open_time=f.time)
            episode.position_size = abs(before)
            episode.max_size = abs(before)
            n_episodes += 1

        if abs(after) <= _POSITION_EPS:
            episode.close(abs(before), f.px, f.closed_pnl, f.time)
            episode.add_fill(f)
            trades.append(episode.to_trade())
            episodes.append(episode.to_episode(closed=True))
            episode = None
        elif (after > 0) != (before > 0):
            # Direction flip: the old episode closes, the new one opens.
            episode.close(abs(before), f.px, f.closed_pnl, f.time)
            episode.add_fill(f)
            trades.append(episode.to_trade())
            episodes.append(episode.to_episode(closed=True))
            episode = _Episode(coin=coin, side=1 if after > 0 else -1, open_time=f.time)
            episode.open(abs(after), f.px)
            n_episodes += 1
        elif abs(after) > abs(before):
            episode.open(abs(after) - abs(before), f.px)
            episode.add_fill(f)
        else:
            episode.close(abs(before) - abs(after), f.px, f.closed_pnl, f.time)
            episode.add_fill(f)

    # An episode that is still open at the end of the data is not a closed
    # round trip, so it is not reported as a trade. But the exchange has
    # already booked the PnL of every partial close inside it, and that money
    # is real, so it is reported separately.
    open_pnl = episode.pnl if episode is not None else 0.0
    open_fees = episode.fees if episode is not None else 0.0
    if episode is not None:
        episodes.append(episode.to_episode(closed=False))
    return trades, gaps, open_pnl, open_fees, n_episodes, episodes


# ---------------------------------------------------------------------------
# the position chain
# ---------------------------------------------------------------------------


def _same_position(a: float, b: float) -> bool:
    """Whether two reported positions are the same position.

    The tolerance is RELATIVE because the API rounds `startPosition` to about
    five significant digits: a real position of -45282246.0 is reported as
    -45282000.0. An absolute tolerance would call that a dropped fill and
    truncate the reconstruction of a real coin.
    """
    scale = max(1.0, abs(a), abs(b))
    return abs(a - b) <= _POSITION_REL_EPS * scale


def _chain_order(coin: str, fills: list[Fill]) -> tuple[list[Fill], str | None]:
    """Order a coin's fills so the position chain holds.

    Returns the ordered fills and, if the chain breaks, a description of the
    break. The fills before the break are returned, the rest are dropped.
    """
    runs: list[list[Fill]] = []
    for f in fills:
        if runs and runs[-1][0].time == f.time:
            runs[-1].append(f)
        else:
            runs.append([f])

    ordered: list[Fill] = []
    expected: float | None = None
    for run in runs:
        placed, broken = _order_run(coin, run, expected)
        if broken is not None:
            return ordered, broken
        ordered.extend(placed)
        last = placed[-1]
        expected = last.start_position + last.delta
    return ordered, None


def _order_run(
    coin: str, run: list[Fill], expected: float | None
) -> tuple[list[Fill], str | None]:
    """Order the fills of one millisecond so the chain continues.

    `expected` is the position the run must start from, or None when the run
    opens the coin's chain and the position before it is unknown.
    """
    if expected is not None:
        placed = _chain_walk(run, expected)
        if placed is None:
            closest = min(run, key=lambda f: abs(f.start_position - expected))
            return [], _gap_message(
                coin,
                closest.time,
                expected,
                closest.start_position,
                "no fill of this millisecond continues the position",
            )
        return placed, None

    # No anchor: any fill may open the run, so try them in the given order.
    for index in range(len(run)):
        candidate = run[index : index + 1] + run[:index] + run[index + 1 :]
        placed = _chain_walk(candidate, None)
        if placed is not None:
            return placed, None
    return [], (
        f"{coin}: chain gap at t={run[0].time}: the {len(run)} fills of this "
        "millisecond do not form a position chain, so reconstruction of "
        f"{coin} stops here"
    )


def _chain_walk(run: list[Fill], anchor: float | None) -> list[Fill] | None:
    """Pick the fills of `run` in the order the chain implies.

    Returns None when no order connects them.

    When several fills of the millisecond match the expected position, the
    CLOSEST one wins, not the first one in the list. Picking by list position
    makes the reconstruction depend on the order the caller happened to
    supply, and the two API endpoints disagree about that order inside a
    millisecond. Choosing by closeness makes the result identical whichever
    order arrives.
    """
    remaining = list(run)
    placed: list[Fill] = []
    position = anchor
    while remaining:
        index = None
        best_distance = None
        for i, f in enumerate(remaining):
            if position is None:
                index = i
                break
            distance = abs(position - f.start_position)
            if not _same_position(position, f.start_position):
                continue
            if best_distance is None or distance < best_distance:
                best_distance = distance
                index = i
        if index is None:
            return None
        f = remaining.pop(index)
        placed.append(f)
        position = f.start_position + f.delta
    return placed


def _gap_message(coin: str, time: int, expected: float, actual: float, why: str) -> str:
    return (
        f"{coin}: chain gap at t={time}: expected position {expected:.6f}, "
        f"API reports {actual:.6f} ({why}); the position changed without a "
        f"matching fill, so reconstruction of {coin} stops here. The cause can "
        f"be a dropped fill, a linked wallet, or an exchange-side adjustment."
    )
