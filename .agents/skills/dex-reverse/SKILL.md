---
name: dex-reverse
description: Deploy and run the keyless DEX wallet screener: discover candidate wallets, rebuild their trade history, classify bot vs human, and export detailed transaction records to CSV. Use when working on the DEX-reverse engine itself, running its pipeline, or adding a chain.
---

# DEX-reverse screener

A keyless on-chain wallet screener. No API key, no paid indexer, one SQLite
file. It finds candidate wallets from DEX pool flow, rebuilds each wallet's
trade history, and classifies bot vs human.

## Prerequisites

Bun only. Install with `bun install`. Zero runtime npm dependencies; the only
dev dependency is TypeScript.

## Commands

```bash
bun install
bun run src/cli.ts discover --networks eth --pool-pages 2 --top-n 30
bun run src/cli.ts history 0x5b43453fce04b92e190f391a83136bfbecedefd1
bun run src/cli.ts classify 0x5b43453fce04b92e190f391a83136bfbecedefd1
bun run src/cli.ts pipeline --networks base,arbitrum,optimism --top-n 10
bun run src/cli.ts export 0x5b43453fce04b92e190f391a83136bfbecedefd1 --networks eth --out ./exports
```

Every command reads and writes the same database, so a run of one leaves the
next with what it needs. `export` writes one CSV per address to
`<out>/<network>__<address>.csv`, one row per token movement.

## Chains

The registry is `src/chains.ts`. Eleven EVM chains plus Solana. EVM addresses
and hashes are 0x-hex; Solana is base58. `src/domain/ids.ts` enforces the
format per network through a total `ADDRESS_FORMATS` map, so a base58 address
for `eth` is unrepresentable.

## Data sources

- GeckoTerminal v2: pool ranking, per-pool trades, token price and decimals.
  Rate limited; see `.field-guide/README.md`.
- Blockscout v2: EVM transactions and token movements. Some chains sit behind
  a Cloudflare challenge intermittently.
- Public RPC: EVM token movements when the explorer cannot answer.
- `api.mainnet-beta.solana.com`: Solana signatures and token-balance diffs.
  `maxSupportedTransactionVersion: 1` is required for recent transactions.

## Verify

```bash
bun test          # unit tests
bun x tsc --noEmit
```

## Key files

- `src/stages/discover.ts`, `history.ts`, `classify.ts`: the three stages.
- `src/stages/features.ts`: the bot-vs-human features and thresholds.
- `src/sources/*.ts`: one adapter per source. `solana.ts` is the non-EVM one.
- `src/store/store.ts`: the SQLite schema and merge rules.
- `src/export/tx-csv.ts`: the CSV projection.
