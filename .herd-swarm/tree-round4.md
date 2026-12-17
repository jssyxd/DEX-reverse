# Swarm round 4 — Gemini audit + data-augmentation workflow

## Wave 1 (dispatched 2026-12-17 03:04 UTC)
- [ ] sw-a fix-enrich-log — ownership: `src/recon/enrich.ts`, `src/recon/log.ts`, recon-enrich/log/cli tests. Status: working
- [ ] sw-b fix-solana-meta — ownership: `src/sources/solana.ts`, `test/solana.test.ts`. Status: working
- [ ] sw-c feat-requirements — ownership: `src/recon/requirements.ts` (new), `tools/recon.ts`, new requirements tests. Status: working

## Wave 2 (pending merges)
- [ ] Merge sw-a / sw-b / sw-c sequentially after review + tests.
- [ ] data leaf: rerun `enrich --force` on 8 chains (correct side + flags + provenance), run `requirements` per chain, verify coverage/logs, update reports.
- [ ] Captain: `docs/audit-gemini-20261217.md`, workflow docs (`docs/recon-enrichment.md`), final summary.

## Audit headline
- Confirmed bug: side semantics inverted in enrich/tests; standard is quote-out+token-in = buy.
- Confirmed gaps: log all `[成交]`; no dust/spam flags; Solana symbol/method null; no wallet eligibility screening; no explicit requirements/coverage workflow.
- Stale/partial Gemini claims: sources no longer hardcoded blockscout in records (`etherscan`/`solana` observed); EVM native legs implemented Round 3; anchor-price + swap propagation already 11 assets 2y.
- Data state: 77 value-moving wallets, 55 zero-paired (71%) across chains; 4mkupA 36 records/57 legs pre-fix all method/symbol null, 6 one-lamport dust legs, 5 txs slot 481971045.
