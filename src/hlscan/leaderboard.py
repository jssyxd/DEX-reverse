"""Leaderboard parsing and candidate screening.

Turns the official leaderboard JSON into `LeaderboardRow` records, then applies
`ScreenConfig` to pick addresses worth pulling fills for.

The screen is deliberately conservative about turnover. `vlm` is traded notional
per window, so `vlm_month / account_value` separates a trend follower (single
digits to tens) from a market maker (hundreds), and the market makers are the
population that cannot be copied.
"""

from __future__ import annotations

from collections.abc import Iterable, Sequence

from .types import Candidate, LeaderboardRow, ScreenConfig, WindowStats


def _windows(raw: dict[str, list]) -> dict[str, WindowStats]:
    out: dict[str, WindowStats] = {}
    for entry in raw.get("windowPerformances", []):
        key, stats = entry[0], entry[1]
        out[key] = WindowStats(
            pnl=float(stats.get("pnl", 0.0)),
            roi=float(stats.get("roi", 0.0)),
            vlm=float(stats.get("vlm", 0.0)),
        )
    return out


def parse_leaderboard(payload: dict) -> list[LeaderboardRow]:
    """Parse the leaderboard document into rows.

    Rows missing a window are skipped rather than defaulted: a partial window
    is not the same as a zero window.
    """
    rows: list[LeaderboardRow] = []
    for raw in payload.get("leaderboardRows", []):
        windows = _windows(raw)
        if not {"day", "week", "month", "allTime"} <= windows.keys():
            continue
        rows.append(
            LeaderboardRow(
                address=raw["ethAddress"].lower(),
                account_value=float(raw.get("accountValue", 0.0)),
                display_name=raw.get("displayName"),
                prize=float(raw.get("prize", 0.0)),
                day=windows["day"],
                week=windows["week"],
                month=windows["month"],
                all_time=windows["allTime"],
            )
        )
    return rows


def _turnover_ratio(row: LeaderboardRow) -> float:
    if row.account_value <= 0:
        return float("inf")
    return row.month.vlm / row.account_value


def screen(
    rows: Iterable[LeaderboardRow],
    config: ScreenConfig | None = None,
) -> list[Candidate]:
    """Filter and rank leaderboard rows into candidates.

    Ranking favours consistency: positive month and all-time PnL, real
    account value, and turnover low enough to be replicable.
    """
    config = config or ScreenConfig()
    candidates: list[Candidate] = []

    for row in rows:
        if row.all_time.pnl < config.min_pnl_all_time:
            continue
        if row.month.pnl < config.min_pnl_month:
            continue
        if row.account_value < config.min_account_value:
            continue
        if row.month.roi < config.min_roi_month:
            continue
        if config.require_positive_week and row.week.pnl <= 0:
            continue

        turnover = _turnover_ratio(row)
        if turnover > config.max_turnover_ratio:
            continue
        if row.month.vlm < config.min_month_vlm:
            continue

        reasons = [
            f"allTime pnl {row.all_time.pnl:,.0f}",
            f"month pnl {row.month.pnl:,.0f} (roi {row.month.roi:.1%})",
            f"account value {row.account_value:,.0f}",
            f"monthly turnover {turnover:.1f}x equity",
        ]
        if row.display_name:
            reasons.insert(0, f"named {row.display_name!r}")
        if row.prize:
            reasons.append(f"leaderboard prize {row.prize}")

        # Score rewards size, sustained profitability and low turnover.
        size_score = min(1.0, row.all_time.pnl / 100_000_000.0)
        roi_score = min(1.0, max(row.month.roi, 0.0) / 1.0)
        calm_score = 1.0 / (1.0 + turnover / 10.0)
        score = 100.0 * (0.5 * size_score + 0.3 * roi_score + 0.2 * calm_score)

        candidates.append(
            Candidate(
                address=row.address,
                account_value=row.account_value,
                display_name=row.display_name,
                pnl_all_time=row.all_time.pnl,
                roi_all_time=row.all_time.roi,
                vlm_all_time=row.all_time.vlm,
                pnl_month=row.month.pnl,
                roi_month=row.month.roi,
                vlm_month=row.month.vlm,
                pnl_week=row.week.pnl,
                roi_week=row.week.roi,
                vlm_week=row.week.vlm,
                turnover_ratio=turnover,
                score=score,
                reasons=tuple(reasons),
            )
        )

    candidates.sort(key=lambda c: c.score, reverse=True)
    return candidates[: config.limit]


def select_candidates(
    payload: dict,
    config: ScreenConfig | None = None,
    *,
    exclude: Sequence[str] = (),
) -> list[Candidate]:
    """Convenience wrapper: parse then screen."""
    excluded = {address.lower() for address in exclude}
    rows = [row for row in parse_leaderboard(payload) if row.address not in excluded]
    return screen(rows, config)
