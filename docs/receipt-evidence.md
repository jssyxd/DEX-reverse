# Receipt swap evidence

Receipt/log-first decoding turns one EVM transaction receipt into a stable
evidence record that can be persisted and re-run without duplicating rows.

## Decoder additions (`src/recon/receipt.ts`)

- Existing Uniswap V2/V3 swap and ERC-20 `Transfer` decoding is unchanged.
- Unknown log topics are ignored; no unknown log is guessed.
- `ReceiptAnalysis.walletResolution` records how the wallet was chosen:
  - `explicit` — `--wallet` / `analyzeReceipt({ wallet })` supplied a valid address.
  - `transaction_from` — receipt `from` was supplied by the RPC receipt.
  - `transfer_participant` — no explicit wallet or `from`; the first transfer's
    participants reduced to one address.
  - `ambiguous` — transfer participants disagree (or are otherwise not one
    address); `wallet` is `null`, legs/action are not guessed.
  - `none` — no wallet signal at all.
- `EvmReceipt.from` is parsed by `src/sources/evm-receipt.ts` when the RPC
  receipt includes `from`.

## Evidence record (`src/recon/receipt-evidence.ts`)

```ts
interface ReceiptEvidenceRecord {
  network: Network;
  txHash: string;
  blockNumber: number | null;
  wallet: string | null;
  walletResolution: WalletResolution;
  action: ReceiptAnalysis["action"];
  status: ReceiptAnalysis["status"];
  legs: ReceiptLeg[];
  transfers: DecodedTransfer[];
  swaps: DecodedSwap[];
  exchangeRate: ExchangeRate | null;
  source: "receipt";
  confidence: number;
  evidenceHash?: string;
}
```

- `buildReceiptEvidence(analysis)` is pure and reads no clock.
- `confidence` is deterministic:
  - `0` when reverted/unknown status or wallet is null.
  - swap: `0.6` base, `+0.2` when every swap resolved both pool tokens,
    `+0.1` when an exchange rate is present, `+0.1` for explicit/`from` wallet.
  - transfers: `0.8` for explicit/`from` wallet, otherwise `0.6`.
  - unknown action: `0.1`.
- `evidenceHash` is SHA-256 over canonical JSON (object keys sorted
  recursively, arrays kept in order) with `evidenceHash` excluded.
- `serializeReceiptEvidence(record)` returns that canonical JSON.
- `selectReceiptWallet({ wallet, transactionFrom, transfers })` implements the
  resolution rules above and is re-exported from the evidence module.
- Idempotence key is `(network, txHash, wallet)`, exposed as
  `receiptEvidenceKey(record)` (`<network>:<txHash>:<wallet>`, empty wallet
  suffix for null).

## Store (`src/store/store.ts`)

`Store.open` runs an idempotent schema migration (`CREATE TABLE IF NOT EXISTS`),
so existing databases gain the additive table on open:

```sql
CREATE TABLE IF NOT EXISTS swap_evidence (
  network       TEXT NOT NULL,
  tx_hash       TEXT NOT NULL,
  wallet        TEXT NOT NULL,
  block_number  INTEGER,
  action        TEXT NOT NULL,
  source        TEXT NOT NULL,
  confidence    REAL NOT NULL,
  evidence_json TEXT NOT NULL,
  updated_at    INTEGER NOT NULL,
  PRIMARY KEY (network, tx_hash, wallet)
);
```

Methods:

- `upsertSwapEvidence(record, updatedAt = Date.now())` — inserts or replaces
  the row keyed by `(network, tx_hash, wallet)`. Throws when `wallet` is null.
- `getSwapEvidence(network, txHash, wallet)` — parsed record or `null`.
- `listSwapEvidence(network, wallet?)` — ordered by block number, tx hash,
  wallet; optional wallet filter.

## CLI (`tools/receipt.ts`)

Existing flags/output are preserved. New flag:

- `--db <path>` — persist the evidence record through `Store`; stdout keeps
  the `{ command, ...analysis, log, evidence }` JSON, and the `evidence`
  object serializes to the same canonical JSON stored in `evidence_json`.

With `--db` and no resolvable wallet (for example `ambiguous`), the command
exits `1` with a clear error naming the ambiguity and asking for `--wallet
<address>`. The store is opened only after the wallet is validated and is
closed in `finally`, so a failed run leaves the database usable. Resolved
wallets (explicit or transaction `from`) are persisted; re-running the same
transaction updates the single row.

## Consumer: `recon enrich --receipt-evidence`

With the opt-in `--receipt-evidence` flag, `tools/recon.ts enrich` reads persisted
`swap_evidence` for each trade's `(network, txHash, wallet)` and applies a conservative
USD fallback after normal stable/series/swap-implied pricing:

- only still-null leg USD values are filled (`usdSource: "receipt_evidence"`);
- evidence must be a successful two-leg swap with an exchange rate;
- network, wallet, direction, token identity (EVM address/native zero address/Solana
  mint), base-unit amount and human decimal amount must match;
- mismatches or ambiguity never fill and record a `receiptEvidence` record with
  `status: "not_filled"` and a reason (`token_mismatch`, `amount_mismatch`,
  `decimals_mismatch`, `evidence_ambiguous`, `usd_already_present`, etc.).

The CLI cursor records whether receipt evidence was enabled, so turning it on reprocesses
previously complete wallets once; reruns remain idempotent.
