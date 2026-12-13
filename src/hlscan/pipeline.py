"""End-to-end pipeline: leaderboard -> candidates -> fills -> trades -> features -> verdict.

This is the integration layer. It owns the wiring between the stages and the
persistence format, and nothing else; the analysis lives in `lifecycle`,
`features` and `classify`.

Everything is local and reproducible. No step needs a key.
"""

from __future__ import annotations

import json
from collections.abc import Sequence
from dataclasses import asdict
from pathlib import Path

from .api import HyperliquidAPI
from .classify import classify
from .features import compute_features
from .leaderboard import select_candidates
from .lifecycle import reconstruct
from .selection import SelectionConfig, SelectionResult, apply_filters
from .strategy import StrategyReport, analyse
from .types import Candidate, FeatureSet, Trade, Verdict, WalletBundle

DAY_MS = 86_400_000

#: A share of the trading result above which the funding the wallet paid or
#: received is worth a note of its own: below it, `net_pnl` and the wallet's
#: realised result are the same number for a reader's purposes. Two per cent
#: is the point where a reader of the report is materially wrong about what
#: the wallet made.
FUNDING_NOTE_MIN_SHARE = 0.02


def _default_window_days() -> int:
    return 90


def analyse_address(
    api: HyperliquidAPI,
    address: str,
    *,
    window_days: int = _default_window_days(),
    start_ms: int | None = None,
    end_ms: int | None = None,
    selection_config: SelectionConfig | None = None,
) -> WalletBundle:
    """Pull everything known about one address and analyse it.

    `start_ms`/`end_ms` default to the last `window_days` days ending now.
    """
    import time

    end = end_ms if end_ms is not None else int(time.time() * 1000)
    start = start_ms if start_ms is not None else end - window_days * DAY_MS

    fills = api.fills_between(address, start, end)
    caps_before = len(api.funding_caps)
    funding = api.funding(address, start)
    new_caps = api.funding_caps[caps_before:]

    report = reconstruct(fills)
    trades = list(report.trades)

    # A chain break is not proof of a dropped fill: an operator running several
    # linked wallets moves size between them, and each address has its own
    # fills. Look for the transfers that explain it.
    linked = _linked_addresses(api, address, start)

    features = compute_features(
        address,
        fills,
        trades,
        funding,
        open_pnl=report.open_pnl,
        open_fees=report.open_fees,
        n_episodes=report.n_episodes,
        episodes=report.episodes,
        window_end=end,
    )
    verdict = classify(features, trades)

    # The concrete rules behind the fills. A detected ladder or a bar-close
    # trigger is evidence that the wallet runs a script, which is far
    # stronger than a score that weighs several weak signals against each
    # other.
    strategy = analyse(fills, trades, address, window_days)

    notes: list[str] = []
    if report.gaps:
        notes.append(f"{len(report.gaps)} position chain gap(s): {report.gaps[0]}")
        if linked:
            notes.append(
                f"the wallet sent or received size to {len(linked)} linked "
                f"address(es) in this window, which can break the position "
                f"chain of a single address: {', '.join(linked[:3])}"
            )
    if report.skipped_fills:
        notes.append(f"{report.skipped_fills} fill(s) did not affect a perp position")
    if len(fills) >= 2000:
        notes.append(
            "fill history is capped at the API limit; counts are a lower bound for this address"
        )
    if not trades:
        notes.append("no closed round trip was reconstructed in the window")

    # The PnL of the episodes that were still open when the window ended is
    # realised money, but it did not come from a closed round trip. Saying so
    # keeps the headline number honest. The share is a magnitude: what
    # matters is how much of the result the open book carries, not whether
    # it pushed the result up or down.
    if report.open_pnl:
        share = abs(report.open_pnl) / abs(features.net_pnl) if features.net_pnl else 0.0
        notes.append(
            f"{report.open_pnl:,.2f} of the result ({share:.0%}) was booked by the "
            "exchange on positions still open at the end of the window; it is "
            "realised but not a closed round trip"
        )

    # Funding is not part of `net_pnl`. It is a different economic component,
    # and the leaderboard PnL these wallets were selected on includes it, so
    # a material funding carry has to be said out loud.
    funding_pnl = features.funding_pnl
    funding_share = (
        abs(funding_pnl) / abs(features.net_pnl) if features.net_pnl else (1.0 if funding_pnl else 0.0)
    )
    if funding_pnl and funding_share >= FUNDING_NOTE_MIN_SHARE:
        notes.append(
            f"funding paid or received {funding_pnl:,.2f} ({funding_share:.0%} of the "
            "trading result); it is NOT part of `net_pnl`, so the wallet's realised "
            f"result including funding is {features.net_pnl_including_funding:,.2f}"
        )
    if new_caps:
        notes.append(
            f"{len(new_caps)} funding window(s) hit the API's 500-row cap, so the "
            "funding figure is incomplete for those windows"
        )

    # The rules the analysis found, and the ones it looked for and did not
    # find. Naming both keeps the claim honest: a wallet with no detected
    # rule is not a wallet with no rules, it is one whose rules were not
    # visible in this window.
    if strategy.rules:
        notes.append(
            "detected "
            + ", ".join(
                f"{rule.name} ({rule.coverage:.0%} of the fills)"
                for rule in strategy.rules
            )
        )
    if strategy.absent:
        notes.append("looked for and not found: " + ", ".join(strategy.absent))

    selection = apply_filters(
        features, verdict, selection_config, n_rules=len(strategy.rules)
    )

    return WalletBundle(
        address=address,
        fills=tuple(fills),
        trades=tuple(trades),
        features=features,
        verdict=verdict,
        funding=tuple(funding),
        strategy=strategy,
        notes=tuple(notes),
        selection={
            "passed": selection.passed,
            "score": selection.score,
            "reasons": list(selection.reasons),
            "failures": list(selection.failures),
        },
    )


def _linked_addresses(api: HyperliquidAPI, address: str, start_ms: int) -> list[str]:
    """Addresses this wallet sent or received size from in the window.

    A leaderboard address can be an operator running several linked wallets.
    Each has its own fills, so the position chain of one address breaks where
    the operator moved size to a sibling.
    """
    try:
        ledger = api.ledger(address, start_ms)
    except Exception:
        return []

    linked: set[str] = set()
    for row in ledger:
        delta = row.get("delta", {})
        kind = delta.get("type")
        if kind not in {"send", "receive", "internalTransfer"}:
            continue
        for key in ("user", "destination"):
            other = delta.get(key)
            if other and other.lower() != address.lower():
                linked.add(other.lower())
    return sorted(linked)


def analyse_candidates(
    api: HyperliquidAPI,
    candidates: Sequence[Candidate],
    *,
    window_days: int = _default_window_days(),
    progress: bool = False,
) -> list[WalletBundle]:
    """Analyse a list of screened candidates, in order."""
    bundles: list[WalletBundle] = []
    for index, candidate in enumerate(candidates, start=1):
        if progress:
            print(f"[{index}/{len(candidates)}] {candidate.address}", flush=True)
        bundle = analyse_address(api, candidate.address, window_days=window_days)
        bundles.append(bundle)
        if progress:
            verdict = bundle.verdict
            print(
                f"    {verdict.label:>10} bot={verdict.bot_score:5.1f} "
                f"human={verdict.human_score:5.1f} archetype={verdict.archetype}",
                flush=True,
            )
    return bundles


def write_bundle(bundle: WalletBundle, directory: Path | str) -> Path:
    """Persist one bundle as JSON. Returns the file path."""
    directory = Path(directory)
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / f"{bundle.address}.json"
    payload = {
        "address": bundle.address,
        "features": asdict(bundle.features),
        "verdict": asdict(bundle.verdict),
        "notes": list(bundle.notes),
        "n_fills": len(bundle.fills),
        "n_trades": len(bundle.trades),
        "trades": [asdict(trade) for trade in bundle.trades],
    }
    path.write_text(json.dumps(payload, indent=2, default=str), encoding="utf-8")
    return path


def load_bundle(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))
