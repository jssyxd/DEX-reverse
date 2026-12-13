"""Shared data contract for the Hyperliquid wallet scanner.

Every module in this package speaks in terms of the dataclasses defined here.
They are frozen so that no stage can mutate another stage's data, and every
stage can be tested in isolation from the network.

Field semantics that were established empirically against the live API are
documented inline. See `.field-guide/hyperliquid-api.md` for the raw evidence.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Literal, Mapping

Side = Literal["long", "short"]

#: Direction change applied by a fill, in units of the coin, verified against
#: 7028 consecutive same-coin fill pairs with zero mismatches.
_DELTA_BY_DIR: dict[str, int] = {
    "Open Long": 1,
    "Close Long": -1,
    "Open Short": -1,
    "Close Short": 1,
    "Long > Short": -1,
    "Short > Long": 1,
}


@dataclass(frozen=True, slots=True)
class Fill:
    """A single executed trade, as returned by the Hyperliquid Info API.

    `time` is epoch milliseconds. `sz` and `px` are always positive; direction
    lives in `side` (`A` = sell, `B` = buy) and in `dir`.
    `start_position` is the signed position size before the fill (negative is
    short). `closed_pnl` is realised PnL booked by this fill, `0` on opens.

    `fee` is normally negative (a taker cost) but positive for maker rebates,
    and it can be exactly zero. Never assume a sign; check it.
    """

    coin: str
    px: float
    sz: float
    side: str
    time: int
    start_position: float
    dir: str
    closed_pnl: float
    fee: float
    hash: str
    oid: int
    crossed: bool
    fee_token: str
    tid: int
    #: The client order id the wallet attached to the order, when it sent
    #: one. Null on most fills, and absent from the row on some wallets.
    cloid: str | None = None
    #: Set when the fill came from a TWAP order, null otherwise.
    twap_id: str | None = None

    @property
    def notional(self) -> float:
        return self.px * self.sz

    @property
    def delta(self) -> float:
        """Signed change this fill applied to the position.

        Zero for `dir` values that are not position-affecting (`Buy`, `Sell`,
        `Spot Dust Conversion`), which move spot balances instead.
        """
        sign = _DELTA_BY_DIR.get(self.dir)
        if sign is None:
            return 0.0
        return sign * self.sz


@dataclass(frozen=True, slots=True)
class Episode:
    """One directional position episode, closed or not.

    An episode runs from the moment a position leaves flat until it returns
    to flat, or until the data ends. It is the unit that answers "how long
    was this book held" and "how much did each position make", which a
    closed round trip alone cannot: a wallet that holds one position for
    weeks completes no round trip inside a window at all.

    `close_time` is `None` when the episode was still open when the data
    ended. Its `hold_seconds` is then unknown, but the episode's booked
    `pnl` is real: the exchange books PnL on every partial close, so an
    open episode has already realised money.
    """

    coin: str
    side: Side
    open_time: int
    close_time: int | None
    open_px: float
    pnl: float
    fees: float
    max_size: float
    fill_tids: tuple[int, ...]
    n_fills: int

    @property
    def is_open(self) -> bool:
        """True when the episode had not returned to flat by the end."""
        return self.close_time is None

    @property
    def hold_seconds(self) -> float | None:
        """The time the position was held, or `None` if it never closed."""
        if self.close_time is None:
            return None
        return (self.close_time - self.open_time) / 1000.0

    @property
    def net_pnl(self) -> float:
        return self.pnl + self.fees


@dataclass(frozen=True, slots=True)
class Trade:
    """A closed round trip reconstructed from a run of fills.

    One trade spans the period from a position leaving flat to the position
    returning to flat on the same coin. `pnl` is gross realised PnL from the
    closing fills; `fees` is the summed fee (negative). `net_pnl` is the sum.

    `mfe`/`mae` are maximum favourable / adverse excursion in USDC, computed
    from the account's own fill prices inside the trade window. They are an
    approximation: they ignore price paths that produced no fill.

    `fill_tids` names the fills the trade owns, in timeline order. A trade is
    a run of fills, not a time window: the reconstruction knows exactly which
    fills belong to it, and `open_time`/`close_time` alone do not say so.
    Two fills of the same coin can share a millisecond, so a consumer that
    rebuilds the trade from its time window picks up the neighbouring
    trade's fills.
    """

    coin: str
    side: Side
    open_time: int
    close_time: int
    open_px: float
    close_px: float
    size: float
    closed_size: float
    pnl: float
    fees: float
    hold_seconds: float
    n_fills: int
    mfe: float
    mae: float
    #: The ids of the fills this trade owns, in timeline order. `tid` is the
    #: API's own key for a fill and is unique per wallet.
    fill_tids: tuple[int, ...] = ()

    @property
    def net_pnl(self) -> float:
        return self.pnl + self.fees

    @property
    def is_win(self) -> bool:
        return self.net_pnl > 0


@dataclass(frozen=True, slots=True)
class WindowStats:
    """One leaderboard time window."""

    pnl: float
    roi: float
    vlm: float


@dataclass(frozen=True, slots=True)
class LeaderboardRow:
    """One address from the official Hyperliquid leaderboard file."""

    address: str
    account_value: float
    display_name: str | None
    prize: float
    day: WindowStats
    week: WindowStats
    month: WindowStats
    all_time: WindowStats


@dataclass(frozen=True, slots=True)
class ScreenConfig:
    """Knobs for leaderboard-stage screening.

    The defaults encode "long-holding, systematic, still profitable" and
    deliberately reject the high-turnover market-making crowd.
    """

    min_pnl_all_time: float = 1_000_000.0
    min_pnl_month: float = 250_000.0
    min_account_value: float = 50_000.0
    max_turnover_ratio: float = 60.0
    min_roi_month: float = 0.05
    require_positive_week: bool = False
    #: Minimum traded notional in the month window. `vlm` is 0 for most
    #: leaderboard rows, and such a wallet has no fills to analyse at all, so
    #: requiring real volume keeps leaderboard artefacts out of the pipeline.
    min_month_vlm: float = 1.0
    limit: int = 200


@dataclass(frozen=True, slots=True)
class Candidate:
    """An address that survived leaderboard-stage screening.

    `turnover_ratio` is `vlm_month / account_value`: traded notional per unit
    of equity in the month. A trend follower sits near 1-10, a market maker
    runs to hundreds.
    """

    address: str
    account_value: float
    display_name: str | None
    pnl_all_time: float
    roi_all_time: float
    vlm_all_time: float
    pnl_month: float
    roi_month: float
    vlm_month: float
    pnl_week: float
    roi_week: float
    vlm_week: float
    turnover_ratio: float
    score: float
    reasons: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class FeatureSet:
    """Behavioural fingerprint of one wallet, derived from its fills.

    Every field is a plain number so the set can be serialised straight to
    parquet and compared across addresses.
    """

    address: str

    # Activity
    n_fills: int
    n_trades: int
    n_coins: int
    active_days: int
    span_days: float
    trades_per_active_day: float
    fills_per_active_day: float

    # Holding behaviour
    median_hold_hours: float
    mean_hold_hours: float
    p10_hold_hours: float
    p90_hold_hours: float
    long_trade_share: float

    # Performance
    win_rate: float
    profit_factor: float
    expectancy_usd: float
    total_pnl: float
    total_fees: float
    net_pnl: float
    max_drawdown_usd: float
    max_consecutive_losses: int
    best_trade_usd: float
    worst_trade_usd: float

    # Funding decomposition
    funding_pnl: float
    funding_share_of_pnl: float

    # Machine-vs-human fingerprints
    hour_entropy: float
    size_cv: float
    pnl_kurtosis: float
    bar_close_ratio: float
    grid_spacing_cv: float
    fill_interval_cv: float
    coin_concentration: float

    #: Position episodes, open or closed. A long-horizon wallet completes very
    #: few round trips inside a window while running many episodes, so this
    #: is the count that says how much the wallet actually did.
    n_episodes: int = 0
    #: Episodes that returned to flat inside the window.
    n_closed_episodes: int = 0
    #: Episodes that were still open when the data ended.
    n_open_episodes: int = 0
    #: The holding period of an episode. A closed episode gives it exactly; an
    #: episode still open gives a lower bound, the time it had been held by
    #: the end of the window. The median over the episodes is the wallet's
    #: holding behaviour even when it never closes a position.
    median_episode_hold_hours: float = 0.0
    #: The shortest holding period seen. A lower bound for open episodes, so
    #: it answers "how briefly does this wallet ever hold a position".
    min_episode_hold_hours: float = 0.0
    #: The longest holding period seen.
    max_episode_hold_hours: float = 0.0
    #: The deepest peak-to-trough decline of the closed round trips' PnL
    #: sequence. It only means anything for a wallet that closed any.
    max_trade_drawdown_usd: float = 0.0
    #: The longest holding period that is actually measured, over the
    #: episodes that returned to flat. A position still open at the end of
    #: the window only gives a lower bound, so it cannot be used to say the
    #: wallet holds for longer than it does.
    max_closed_episode_hold_hours: float = 0.0
    #: Win rate over episodes. An open episode counts, because the exchange
    #: books its PnL on every partial close.
    episode_win_rate: float = 0.0
    #: Profit factor over episodes, on the same basis.
    episode_profit_factor: float = 0.0
    #: Dispersion of the episode sizes, the unit of capital the wallet puts
    #: behind one position at a time.
    episode_size_cv: float = 0.0

    # ---- what the headline number does and does not contain -----------
    #: The PnL the exchange booked on the position episodes that were still
    #: open when the window ended, gross of their fees. A partial close
    #: books PnL at once, so this money is realised even though the round
    #: trip never closed. It is part of `total_pnl` and `net_pnl`, and it is
    #: reported on its own because no closed round trip carries it.
    open_episode_pnl: float = 0.0
    #: `net_pnl` plus the funding the wallet paid or received. Funding is a
    #: different economic component, so it is never folded into `net_pnl`.
    net_pnl_including_funding: float = 0.0

    # ---- order-level activity -------------------------------------------
    #: Orders the wallet placed, recovered by collapsing its fills on `oid`.
    #: One sweeping taker order returns dozens of fills, so this is the count
    #: that says how often the wallet acted.
    n_orders: int = 0
    #: Orders per day over the span between the first and the last order. A
    #: span shorter than a day counts as a day. None when there are no orders.
    orders_per_day: float | None = None
    #: Orders per day on the days the wallet actually traded. This is the
    #: rate that says how fast it acted when it acted, and it is the one the
    #: decisive rule reads. None when there are no orders.
    orders_per_active_day: float | None = None
    #: Coefficient of variation of the gaps between consecutive orders, in
    #: seconds. None with fewer than three orders.
    order_interval_cv: float | None = None
    #: Coefficient of variation of the order notionals in USD. None with fewer
    #: than two orders.
    order_notional_cv: float | None = None
    #: Share of orders that carried a client order id. None with no orders.
    cloid_ratio: float | None = None
    #: Share of orders that came from a TWAP. None with no orders.
    twap_ratio: float | None = None
    #: Share of orders that rested on the book. None with no orders.
    maker_ratio: float | None = None
    #: Order-frequency tier: "UHFT", "HFT", "MFT", "LFT" or "unknown".
    freq_tier: str = "unknown"

    @property
    def median_hold_hours_safe(self) -> float:
        return self.median_hold_hours


@dataclass(frozen=True, slots=True)
class Verdict:
    """Human-vs-machine classification and strategy archetype.

    `bot_score` and `human_score` are independent 0-100 signals; they need not
    sum to 100. `label` is the final call. `reasons` lists the evidence that
    moved the score, so a verdict can be argued with.
    """

    address: str
    label: Literal["bot", "human", "hybrid", "insufficient_data"]
    bot_score: float
    human_score: float
    archetype: str
    confidence: float
    reasons: tuple[str, ...] = field(default_factory=tuple)


@dataclass(frozen=True, slots=True)
class WalletBundle:
    """Everything known about one wallet, in one immutable container.

    This is the unit that gets persisted and handed between stages, so no
    stage has to reach back for a file or re-query the network.
    """

    address: str
    fills: tuple[Fill, ...]
    trades: tuple[Trade, ...]
    features: FeatureSet
    verdict: Verdict
    #: Raw funding payments as returned by the API, kept for audit.
    funding: tuple[Mapping[str, Any], ...] = ()
    #: The concrete rules found behind the fills. A detected price ladder or
    #: bar-close trigger is direct evidence that the wallet runs a script.
    strategy: Any = None
    #: Human-readable notes gathered while assembling the bundle.
    notes: tuple[str, ...] = ()
    #: Outcome of the behavioural filter, when the bundle was selected.
    selection: Mapping[str, Any] | None = None
