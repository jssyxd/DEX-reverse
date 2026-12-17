# Swarm round 4 — Gemini audit + data-augmentation workflow

## Wave 1 (merged 6f85ca6 + sw-d follow-up)
- [x] sw-a fix-enrich-log — corrected side semantics (quote out + token in = buy), added `usdSource`/`flags`, human-readable log labels/stats. 66 tests pass in worktree.
- [x] sw-b fix-solana-meta — program-id extraction, protocol labels, known mint/native symbols. 18 tests pass.
- [x] sw-c feat-requirements — `requirements` command/module: wallet screening + price coverage/swap-implied/unpriced audit + markdown/JSON output. 16 tests pass.
- [x] sw-d fix-requirements-solana — Solana screening fallback when method metadata absent (>=3 paired + >=20% ratio). 20 tests pass.

## Wave 2
- [x] data-audit-round4 — backup `data/recon-pre-audit-20261217/`; cleared old derived side; forced enrich all 8 chains (errors 0, 10/10 complete); ran requirements all chains; verified corrected Solana/Optimism sides, dust/spam flags, zero `[成交]` logs, idempotent polygon rerun (same sha256); refreshed Solana screening (7 trader candidates) after sw-d.
- [x] docs — `docs/audit-gemini-20261217.md`, `docs/recon-enrichment.md` workflow/semantics updates, README/research correction, field guide not yet appended.

## Final checks
- `bun x tsc --noEmit` clean.
- `env -u ETHERSCAN_API_KEY bun test`: 193 pass / 0 fail (21 files).
- All 8 chains `allRequiredPricesCovered: true`, `missingAssets: []`; required assets: ETH, ARB, BTC, POL, OP, AVAX, SOL.
- Remaining roadmap: ClassifyStage airdrop filtering, arbitrary Solana token metadata/pool liquidity, Solana history refetch for program labels, FIFO/PnL + unmatched outflow, bundle/session aggregation, quote tiers.
