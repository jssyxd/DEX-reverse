"""Solana wallet discovery and screening through Birdeye.

Hyperliquid publishes a leaderboard, so its lead list is free. Solana has no
equivalent, so the lead list is built from Birdeye's per-token top traders over
a short curated list of mainstream assets and tokenised RWA. The research brief
excludes meme coins, which is why the list is curated instead of taken from
whatever is trending.

The screen keeps a wallet that traded enough, made a realized profit, and did
not churn. Turnover here is traded notional per dollar of realized profit: a
wallet that earns basis points on the same token over and over turns over
hundreds of dollars for each one it keeps, and a market maker cannot be copied.

The numbers the screen is calibrated on are in `.field-guide/birdeye-api.md`.
"""

from __future__ import annotations

from collections.abc import Iterable, Sequence
from dataclasses import dataclass, replace
from typing import Any, Literal

from .birdeye import BirdeyeAPI

AssetClass = Literal["mainstream", "rwa"]
Direction = Literal["buy", "sell"]


@dataclass(frozen=True, slots=True)
class TokenSpec:
    """One curated token: what it is and where it lives."""

    symbol: str
    address: str
    chain: str
    asset_class: AssetClass


#: Every mint below resolved on Birdeye's `token_overview` under the symbol
#: given here, measured 2026-12-13. An address that is not a real mint returns
#: either HTTP 400 or an overview of nulls, and then no trader is ever found.
TOKENS: tuple[TokenSpec, ...] = (
    TokenSpec("SOL", "So11111111111111111111111111111111111111112", "solana", "mainstream"),
    TokenSpec("JUP", "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", "solana", "mainstream"),
    TokenSpec("PYTH", "HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3", "solana", "mainstream"),
    TokenSpec("RAY", "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R", "solana", "mainstream"),
    TokenSpec("USDC", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "solana", "mainstream"),
    TokenSpec("USDT", "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", "solana", "mainstream"),
    TokenSpec("ONDO", "ondohH8Vssxiqcy5u6Efi4AYN17KZrzQtv2a91dnrgW", "solana", "rwa"),
    TokenSpec("USDY", "A1KLoBrKBde8Ty9qtNQUtq3C2ortoC3u7twggz7sEto6", "solana", "rwa"),
)


@dataclass(frozen=True, slots=True)
class TokenLeg:
    """One wallet's activity on one token, as `top_traders` reports it.

    The counts and the PnL cover the requested window. `first_trade` does not:
    it is the wallet's first trade on this token ever, so it usually predates
    the window by months.
    """

    symbol: str
    asset_class: AssetClass
    trades: int
    volume_usd: float
    realized_pnl: float
    unrealized_pnl: float
    first_trade: int
    last_trade: int
    tags: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class SolCandidate:
    """A wallet that traded one or more of the curated tokens.

    The totals are the sums over `legs`, and `first_trade` and `last_trade`
    span them. `reasons` is empty until the screen has kept the wallet.
    """

    address: str
    legs: tuple[TokenLeg, ...]
    trades: int
    volume_usd: float
    realized_pnl: float
    unrealized_pnl: float
    first_trade: int
    last_trade: int
    tags: tuple[str, ...]
    reasons: tuple[str, ...]

    @property
    def turnover(self) -> float:
        """Traded notional per dollar of realized profit, infinite without profit."""
        if self.realized_pnl <= 0:
            return float("inf")
        return self.volume_usd / self.realized_pnl


@dataclass(frozen=True, slots=True)
class SolScreenConfig:
    """Knobs for the Solana discovery screen.

    The defaults are calibrated on a 30-day window, which is what `discover`
    asks for. Measured 2026-12-13 over the eight tokens, no wallet had a
    turnover under 100 over 24 hours, and over 30 days a cap of 50 left only
    wallets trading at most a few times a day. A `max_turnover` of 50 is a
    realized profit of two cents per dollar traded.
    """

    min_trades: int = 10
    min_realized_pnl: float = 0.0
    max_turnover: float = 50.0


@dataclass(frozen=True, slots=True)
class SolTrade:
    """What one swap did with one of its two tokens.

    A swap produces two of these: a buy of the token the wallet received and a
    sell of the token it gave. Both carry the swap's own notional, which is the
    `volume_usd` Birdeye reports for the row. `pool` is the venue Birdeye
    reports as `source`, such as `whirlpool`.
    """

    timestamp: int
    token: str
    token_address: str
    direction: Direction
    size: float
    price: float
    notional_usd: float
    pool: str
    tx_hash: str


def _leg(token: TokenSpec, item: dict[str, Any]) -> TokenLeg:
    return TokenLeg(
        symbol=token.symbol,
        asset_class=token.asset_class,
        trades=int(item["trade"]),
        volume_usd=float(item["volumeUsd"]),
        realized_pnl=float(item["realizedPnl"]),
        unrealized_pnl=float(item["unrealizedPnl"]),
        first_trade=int(item["firstTradeUnixTime"]),
        last_trade=int(item["lastTradeUnixTime"]),
        tags=tuple(item.get("tags") or ()),
    )


def screen(
    candidates: Iterable[SolCandidate],
    config: SolScreenConfig | None = None,
) -> list[SolCandidate]:
    """Keep the wallets that traded enough, made money, and did not churn.

    The kept wallets carry the reasons they were kept, most profitable first.
    """
    config = config or SolScreenConfig()
    kept: list[SolCandidate] = []

    for candidate in candidates:
        if candidate.trades < config.min_trades:
            continue
        if candidate.realized_pnl <= config.min_realized_pnl:
            continue
        if candidate.turnover > config.max_turnover:
            continue

        reasons = [
            f"{candidate.trades} trades on {', '.join(leg.symbol for leg in candidate.legs)}",
            f"realized pnl {candidate.realized_pnl:,.0f} on {candidate.volume_usd:,.0f} volume",
            f"turnover {candidate.turnover:.1f}x realized pnl",
        ]
        if candidate.tags:
            reasons.append(f"tagged {', '.join(candidate.tags)}")
        kept.append(replace(candidate, reasons=tuple(reasons)))

    kept.sort(key=lambda candidate: candidate.realized_pnl, reverse=True)
    return kept


def discover(
    client: BirdeyeAPI,
    *,
    tokens: Sequence[TokenSpec] = TOKENS,
    config: SolScreenConfig | None = None,
    time_frame: str = "30d",
    sort_by: str = "realized_pnl",
    limit: int = 10,
) -> list[SolCandidate]:
    """Find the wallets worth studying across the curated tokens.

    One `top_traders` request per token. A wallet that shows up on several
    tokens is one candidate with one leg per token, and the screen judges the
    wallet's totals rather than any single token.
    """
    legs_by_address: dict[str, list[TokenLeg]] = {}
    for token in tokens:
        items = client.top_traders(
            token.address, sort_by=sort_by, time_frame=time_frame, limit=limit
        )
        for item in items:
            legs_by_address.setdefault(str(item["owner"]), []).append(_leg(token, item))

    candidates = [
        SolCandidate(
            address=address,
            legs=tuple(legs),
            trades=sum(leg.trades for leg in legs),
            volume_usd=sum(leg.volume_usd for leg in legs),
            realized_pnl=sum(leg.realized_pnl for leg in legs),
            unrealized_pnl=sum(leg.unrealized_pnl for leg in legs),
            first_trade=min(leg.first_trade for leg in legs),
            last_trade=max(leg.last_trade for leg in legs),
            tags=tuple(dict.fromkeys(tag for leg in legs for tag in leg.tags)),
            reasons=(),
        )
        for address, legs in legs_by_address.items()
    ]
    return screen(candidates, config)


_DIRECTION_BY_TYPE_SWAP: dict[str, Direction] = {"to": "buy", "from": "sell"}


def _trades(item: dict[str, Any]) -> list[SolTrade]:
    return [
        SolTrade(
            timestamp=int(item["block_unix_time"]),
            token=str(side["symbol"]),
            token_address=str(side["address"]),
            direction=_DIRECTION_BY_TYPE_SWAP[side["type_swap"]],
            size=float(side["ui_amount"]),
            price=float(side["price"]),
            notional_usd=float(item["volume_usd"]),
            pool=str(item["source"]),
            tx_hash=str(item["tx_hash"]),
        )
        for side in (item["base"], item["quote"])
    ]


def fetch_trades(
    client: BirdeyeAPI,
    address: str,
    *,
    limit: int = 100,
    offset: int = 0,
    after_time: int | None = None,
    before_time: int | None = None,
) -> list[SolTrade]:
    """The swaps of one wallet, oldest first, two records per swap.

    The API returns newest first and at most 100 rows per request, with
    `offset + limit` capped at 10000. It rejects a request carrying both
    `after_time` and `before_time`, so pass one bound at a time.

    A pool names its own base and quote, so the base side is as often a
    stablecoin as the token a candidate was found on. Both sides are returned
    and the caller filters on `token_address`.
    """
    items = client.trader_txs(
        address, limit=limit, offset=offset, after_time=after_time, before_time=before_time
    )
    trades = [trade for item in items if item.get("tx_type") == "swap" for trade in _trades(item)]
    trades.sort(key=lambda trade: trade.timestamp)
    return trades
