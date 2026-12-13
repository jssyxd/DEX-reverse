"""Tests for the Solana discovery and screen.

The Birdeye fixtures are verbatim captures. The captured rows are the market
makers the screen has to drop: wallets that trade a token hundreds of times for
a basis point of profit. The swing trader the screen has to keep is synthetic,
because no captured row has a turnover low enough to survive the screen.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from hlscan.sol import (
    TOKENS,
    SolCandidate,
    SolScreenConfig,
    TokenLeg,
    TokenSpec,
    discover,
    fetch_trades,
    screen,
)

FIXTURES = Path(__file__).parent / "fixtures"
JUP = TokenSpec("JUP", "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", "solana", "mainstream")
SOL = TokenSpec("SOL", "So11111111111111111111111111111111111111112", "solana", "mainstream")
WALLET = "FkaLnX17cXZGyeu3kZGdHCNdFMJJzBrPPYVvd18B3MZp"
BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"


def _items(name: str) -> list[dict[str, Any]]:
    return json.loads((FIXTURES / name).read_text())["data"]["items"]


def _row(
    owner: str,
    *,
    trade: int,
    volume_usd: float,
    realized_pnl: float,
    unrealized_pnl: float = 0.0,
    first: int = 1_700_000_000,
    last: int = 1_700_500_000,
    tags: list[str] | None = None,
) -> dict[str, Any]:
    return {
        "owner": owner,
        "trade": trade,
        "volumeUsd": volume_usd,
        "realizedPnl": realized_pnl,
        "unrealizedPnl": unrealized_pnl,
        "firstTradeUnixTime": first,
        "lastTradeUnixTime": last,
        "tags": tags or [],
    }


class FakeBirdeye:
    """Records what discovery asks for and answers from a table."""

    def __init__(self, traders: dict[str, list[dict[str, Any]]], txs: list[dict[str, Any]] = ()) -> None:
        self._traders = traders
        self._txs = list(txs)
        self.calls: list[tuple[str, dict[str, Any]]] = []

    def top_traders(self, token_address: str, **kwargs: Any) -> list[dict[str, Any]]:
        self.calls.append((token_address, kwargs))
        return self._traders.get(token_address, [])

    def trader_txs(self, address: str, **kwargs: Any) -> list[dict[str, Any]]:
        self.calls.append((address, kwargs))
        return self._txs


def _solo(leg: TokenLeg) -> SolCandidate:
    return SolCandidate(
        address=WALLET,
        legs=(leg,),
        trades=leg.trades,
        volume_usd=leg.volume_usd,
        realized_pnl=leg.realized_pnl,
        unrealized_pnl=leg.unrealized_pnl,
        first_trade=leg.first_trade,
        last_trade=leg.last_trade,
        tags=leg.tags,
        reasons=(),
    )


def _captured_leg(index: int) -> TokenLeg:
    item = _items("birdeye_top_traders_jup.json")[index]
    return TokenLeg(
        symbol=JUP.symbol,
        asset_class=JUP.asset_class,
        trades=int(item["trade"]),
        volume_usd=float(item["volumeUsd"]),
        realized_pnl=float(item["realizedPnl"]),
        unrealized_pnl=float(item["unrealizedPnl"]),
        first_trade=int(item["firstTradeUnixTime"]),
        last_trade=int(item["lastTradeUnixTime"]),
        tags=tuple(item["tags"]),
    )


def test_token_list_holds_only_real_mints() -> None:
    def decode(address: str) -> bytes:
        value = 0
        for character in address:
            value = value * 58 + BASE58.index(character)
        body = value.to_bytes((value.bit_length() + 7) // 8, "big")
        return b"\x00" * (len(address) - len(address.lstrip("1"))) + body

    assert len({token.symbol for token in TOKENS}) == len(TOKENS)
    assert len({token.address for token in TOKENS}) == len(TOKENS)
    assert all(len(decode(token.address)) == 32 for token in TOKENS), "a mint is 32 bytes"
    assert {token.asset_class for token in TOKENS} == {"mainstream", "rwa"}
    assert {token.chain for token in TOKENS} == {"solana"}


def test_screen_keeps_a_profitable_low_turnover_wallet() -> None:
    swing = _solo(
        TokenLeg(
            symbol="JUP",
            asset_class="mainstream",
            trades=30,
            volume_usd=60_000.0,
            realized_pnl=12_000.0,
            unrealized_pnl=-300.0,
            first_trade=1_700_000_000,
            last_trade=1_700_500_000,
            tags=("smart_trader",),
        )
    )

    kept = screen([swing])

    assert len(kept) == 1
    assert kept[0].turnover == 5.0
    assert "turnover 5.0x realized pnl" in kept[0].reasons
    assert "realized pnl 12,000 on 60,000 volume" in kept[0].reasons
    assert "tagged smart_trader" in kept[0].reasons


def test_screen_drops_a_market_maker() -> None:
    sniper = _solo(_captured_leg(0))

    assert sniper.trades == 742
    assert sniper.turnover > 100.0
    assert screen([sniper]) == []
    assert screen([sniper], SolScreenConfig(min_trades=0)) == [], "turnover alone drops it"


def test_screen_drops_wallets_below_the_floor_or_without_profit() -> None:
    def leg(trades: int, realized_pnl: float) -> TokenLeg:
        return TokenLeg(
            symbol="JUP",
            asset_class="mainstream",
            trades=trades,
            volume_usd=10_000.0,
            realized_pnl=realized_pnl,
            unrealized_pnl=0.0,
            first_trade=1_700_000_000,
            last_trade=1_700_500_000,
            tags=(),
        )

    assert screen([_solo(leg(trades=5, realized_pnl=2_000.0))]) == []
    assert screen([_solo(leg(trades=50, realized_pnl=0.0))]) == []
    assert screen([_solo(leg(trades=50, realized_pnl=-200.0))]) == []


def test_discover_aggregates_one_wallet_across_two_tokens() -> None:
    client = FakeBirdeye(
        {
            JUP.address: [
                _row(
                    WALLET,
                    trade=12,
                    volume_usd=40_000.0,
                    realized_pnl=8_000.0,
                    unrealized_pnl=-500.0,
                    first=1_700_000_000,
                    last=1_700_500_000,
                    tags=["smart_trader"],
                )
            ],
            SOL.address: [
                _row(
                    WALLET,
                    trade=8,
                    volume_usd=10_000.0,
                    realized_pnl=2_000.0,
                    unrealized_pnl=100.0,
                    first=1_699_000_000,
                    last=1_700_900_000,
                    tags=["smart_trader", "sniper"],
                )
            ],
        }
    )

    candidates = discover(client, tokens=(JUP, SOL))

    assert len(candidates) == 1
    found = candidates[0]
    assert found.address == WALLET
    assert [leg.symbol for leg in found.legs] == ["JUP", "SOL"]
    assert found.trades == 20
    assert found.volume_usd == 50_000.0
    assert found.realized_pnl == 10_000.0
    assert found.unrealized_pnl == -400.0
    assert found.first_trade == 1_699_000_000
    assert found.last_trade == 1_700_900_000
    assert found.tags == ("smart_trader", "sniper")
    assert "20 trades on JUP, SOL" in found.reasons


def test_discover_asks_every_token_for_the_documented_window() -> None:
    client = FakeBirdeye({})

    assert discover(client) == []
    assert client.calls == [
        (token.address, {"sort_by": "realized_pnl", "time_frame": "30d", "limit": 10})
        for token in TOKENS
    ]


def test_discover_keeps_the_survivor_and_explains_it() -> None:
    swing = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin"
    client = FakeBirdeye(
        {
            JUP.address: [
                *_items("birdeye_top_traders_jup.json"),
                _row(swing, trade=30, volume_usd=60_000.0, realized_pnl=12_000.0),
            ]
        }
    )

    candidates = discover(client, tokens=(JUP, SOL))

    assert [candidate.address for candidate in candidates] == [swing]
    assert "turnover 5.0x realized pnl" in candidates[0].reasons


def test_fetch_trades_normalises_swaps_oldest_first() -> None:
    client = FakeBirdeye({}, txs=_items("birdeye_trader_txs.json"))

    trades = fetch_trades(client, WALLET)

    assert [(trade.timestamp, trade.token, trade.direction) for trade in trades] == [
        (1797168325, "SPYx", "buy"),
        (1797168325, "USDC", "sell"),
        (1797168331, "KMNO", "sell"),
        (1797168331, "USDC", "buy"),
        (1797168335, "SOL", "sell"),
        (1797168335, "USDC", "buy"),
    ]

    bought = trades[0]
    assert bought.token_address == "XsoCS1TfEyfFhfvj8EtZ528L3CaKBDBRqRapnBbDF2W"
    assert bought.size == 0.26008887
    assert bought.price == 710.323383340673
    assert bought.notional_usd == 184.7472101954115
    assert bought.pool == "raydium_clamm"
    assert bought.tx_hash == (
        "5hH27qFPEkM2DEdnpEMmRj9RcsFLZr2qtWb5YHPfktyYczRoT9xaXizYsgYzTHqo1QmK5H9RXsZ6sztLTAH2URKF"
    )

    sold = trades[4]
    assert sold.token_address == "So11111111111111111111111111111111111111112"
    assert sold.size == 29.257393409
    assert sold.price == 57.395748775628526
    assert sold.notional_usd == 1679.2500019326937
    assert sold.pool == "whirlpool"


def test_fetch_trades_passes_the_window_to_the_client() -> None:
    client = FakeBirdeye({})

    assert fetch_trades(client, WALLET, limit=50, offset=100, after_time=1797160000) == []
    assert client.calls == [
        (WALLET, {"limit": 50, "offset": 100, "after_time": 1797160000, "before_time": None})
    ]


def test_fetch_trades_leaves_out_rows_that_are_not_swaps() -> None:
    rows = _items("birdeye_trader_txs.json")
    transfer = {**rows[0], "tx_type": "transfer"}
    client = FakeBirdeye({}, txs=[transfer, rows[1]])

    trades = fetch_trades(client, WALLET)

    assert [(trade.timestamp, trade.token) for trade in trades] == [
        (1797168331, "KMNO"),
        (1797168331, "USDC"),
    ]
