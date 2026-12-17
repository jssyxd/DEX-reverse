# Round 6 decisions (2026-12-17)

Goal: continue round 5 unfinished work without conflicting with merged main.

## Work items
1. **r6-src** — sourcing pipeline hardening:
   - Owns `src/sourcing/**`, `tools/leaderboard.ts`, `config/sourcing-sources.json`, `test/sourcing-*.test.ts`, `docs/sourcing.md`.
   - Add pagination to json-api pulls (manifest `pagination` optional config, bounded by maxPages; keep existing entries backwards-compatible).
   - Add `--cache-dir` / TTL caching for manifest HTTP fetches (optional, deterministic tests; cache key from method+url+relevant request body, never store secrets).
   - Add optional HTML table extraction with metrics (`<tr>`/`<td>` cells, header mapping) and manifest field; existing address scan remains fallback.
   - Add keyed source manifest entries only using header env names (never values); tests use injectable fetch/env.
2. **r6-recon** — receipt evidence into recon:
   - Owns `src/recon/enrich.ts`, `src/recon/receipt-evidence.ts`, `src/recon/ledger.ts`, `src/recon/receipt.ts`, `src/store/store.ts`, `tools/recon.ts`, `tools/receipt.ts`, `test/**`.
   - Wire persisted `swap_evidence` into `recon enrich` price/side fallback where trade tx matches evidence; never overwrite authoritative enrich values; add explicit flags/provenance and tests.
   - Keep backwards compatibility of existing CLI flags/output; do not touch sourcing files.

## Ownership
- r6-src: sourcing files above (disjoint from r6-recon).
- r6-recon: recon/store/tools files above (disjoint from r6-src).
- captain: docs/examples/config integration, review, merge, tests, push.

## Verification
- Each worker runs only scoped tests/typecheck in its worktree.
- Captain runs full `bun test`, `tsc --noEmit`, and records results.
