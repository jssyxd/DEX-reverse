# Public DEX leaderboard / community sourcing

This module builds candidate wallet lists from public DEX leaderboards, ranking sites, analytics exports, and community lists. It is offline-testable and deterministic, uses public data only, and never stores or writes secrets.

The output is a normalized, deduplicated, ranked candidate list (`candidates.jsonl`) plus fixed-size tier files (`tier-10.txt`, `tier-100.txt`, `tier-1000.txt`, `tier-2000.txt`) for downstream wallet screening (`tools/recon.ts`).

## Layout

| File | Role |
| --- | --- |
| `src/sourcing/types.ts` | Normalized `SourceCandidate`, `MergedCandidate`, manifest/config/report types |
| `src/sourcing/normalize.ts` | Network aliases, strict address validation, numeric/date parsing, record normalization |
| `src/sourcing/file-adapter.ts` | CSV / JSON / JSONL parser and configurable column mapping |
| `src/sourcing/json-api-adapter.ts` | Manifest-driven JSON API adapter with pure payload parser and injectable `fetch` |
| `src/sourcing/html-adapter.ts` | Manifest-driven HTML leaderboard adapter with pure extractor and injectable `fetch` |
| `src/sourcing/manifest.ts` | Manifest and `--config` validation/loading |
| `src/sourcing/merge.ts` | Dedupe, per-field merge, score, filters, deterministic tier selection |
| `src/sourcing/files.ts` | Deterministic renderers and writers for all output files |
| `tools/leaderboard.ts` | Standalone CLI |
| `config/sourcing-sources.json` | Public source manifest (live-verified entries + key-gated manuals) |
| `config/sourcing-dune-example.json` | Example `--config` mapping for a Dune CSV export |
| `test/sourcing-*.test.ts` | Offline tests (no live network) |

## Normalized candidate

Every adapter emits `SourceCandidate`:

| Field | Type | Notes |
| --- | --- | --- |
| `network` | `Network \| "unknown"` | Existing engine union (`src/chains.ts`) or `"unknown"` |
| `address` | string | EVM: `0x` + 40 hex, lowercased. Solana: exact base58 (case preserved) |
| `sourceId` | string | Stable source identifier |
| `sourceUrl` | string | Row URL, manifest URL, or input path |
| `rank?` | integer >= 1 | Leaderboard position; for HTML sources it is first-seen order |
| `pnlUsd?` | number | May be negative |
| `roiPct?` | number | Percent points (e.g. `12.5` = 12.5%) |
| `volumeUsd?` | number >= 0 | |
| `winRate?` | number 0..1 | Percent inputs are converted (`55%` -> `0.55`) |
| `tradeCount?` | integer >= 0 | |
| `label?` | string | Trimmed non-empty label/tag/name |
| `observedAt` | ISO string \| unix seconds \| null | Latest observation wins on merge; never filled with the wall clock |
| `raw` | unknown | Original row/record or HTML match metadata |
| `confidence` | number 0..1 | Source confidence; default `0.8` verified, `0.5` unverified |
| `verified` | boolean | Source-level verification flag |
| `evidence` | `CandidateEvidence` | `sourceId`, `sourceUrl`, `verified`, `confidence`, `observedAt` |

### Network mapping (conservative)

Trusted aliases include:

- EVM: `eth`/`ethereum`/`mainnet`, `bsc`/`bnb`/`bnb chain`/`binance smart chain`, `base`, `arbitrum`/`arbitrum one`/`arb`, `polygon`/`polygon pos`/`matic` -> `polygon_pos`, `optimism`/`op`/`op mainnet`, `avax`/`avalanche`/`avalanche c chain`, `zksync`/`zksync era`, `scroll`, `linea`, `celo`.
- Solana: `solana`/`sol`/`solana mainnet`.

Rules:

- A recognized network validates the address format and emits that network.
- Missing network: a valid EVM address maps to `"unknown"` (EVM addresses are shared across chains); a valid base58 address maps to `"solana"` (format is unique to Solana).
- An unrecognized network name (or a source whose chain is not in the engine union, e.g. Hyperliquid L1 / Orderly) maps conservatively to `"unknown"`.
- A format mismatch (EVM address with `solana`, base58 with `eth`) is a per-row error.
- Solana addresses keep exact case; EVM addresses are lowercased.

## Live-verified source catalog

`config/sourcing-sources.json` contains runnable entries only for URLs/response schemas observed in `research/leaderboard-web.md` / `research/leaderboard-social.md` or re-probed live on 2026-12-17. `verified: true` means the URL and response/content shape were observed; it does not mean the self-reported performance metrics are audited.

| Id | Kind | Adapter | Network | Verified | Notes |
| --- | --- | --- | --- | --- | --- |
| `hyperliquid` | json-api | GET official stats JSON, `jsonPath: leaderboardRows` | unknown | yes | `https://stats-data.hyperliquid.xyz/Mainnet/leaderboard`; ~40 MB single JSON; perps only; EVM-format Hyperliquid L1 accounts -> unknown; addresses + labels only (no metric mapping) |
| `binance-web3-solana` | json-api | GET keyless BAPI, `jsonPath: data.data` | solana | yes | `chainId=CT_501`, period 30d, pageSize 20, bounded pagination `pageNo` 0..2; fields address/addressLabel/realizedPnl/realizedPnlPercent/totalVolume/winRate/totalTxCnt |
| `binance-web3-bsc` | json-api | GET keyless BAPI, `jsonPath: data.data` | bsc | yes | `chainId=56`, same schema |
| `binance-web3-base` | json-api | GET keyless BAPI, `jsonPath: data.data` | base | yes | `chainId=8453`, same schema |
| `binance-web3-eth` | json-api | GET keyless BAPI, `jsonPath: data.data` | eth | yes | `chainId=1`, same schema |
| `orderly` | json-api | POST public query, `jsonPath: data.rows` | unknown | yes | `topAddresses` body for `PERP_BTC_USDC`, `pnl_7d`, limit 50; mapping pnl_7d/volume_7d/win_rate_7d/trade_count_24h; perps only; EVM-format Orderly accounts -> unknown |
| `thrive-hyperliquid` | html | strict EVM extraction | unknown | yes | `https://thrive.fi/leaderboards/hyperliquid`; SSR table; Hyperliquid L1 EVM addresses -> unknown |
| `thrive-photon` | html | strict Solana extraction | solana | yes | `https://thrive.fi/leaderboards/photon`; aggregated Photon board |
| `solanatracker-pnl` | html | strict Solana extraction | solana | yes | `https://www.solanatracker.io/leaderboard/pnl`; SSR page; JSON API requires key |
| `dextrading-top-traders` | html | auto EVM/Solana extraction | multi | yes | `https://dextrading.com/top-traders`; mixed-chain page; EVM -> unknown, Solana -> solana |
| `subglow-24h` | html | strict Solana extraction | solana | yes | `https://subglow.io/copy-trading/leaderboard/24h`; realized PnL board window fixed in URL |
| `uwuu-traders` | html | strict Solana extraction | solana | yes | `https://uwuu.ai/traders`; large (~1.6 MB) curated directory |
| `kolscan` | html | strict Solana extraction | solana | yes | `https://kolscan.io/leaderboard`; SSR leaderboard |
| `openchainbench-perps` | html | strict EVM extraction | unknown | yes | `https://openchainbench.com/perps/leaderboard`; Hyperliquid/Extended/Pacifica; EVM accounts -> unknown |
| `okx-copy-trade-solana` | html | strict Solana extraction | solana | yes | `https://web3.okx.com/copy-trade/leaderboard/solana`; HTML only because the JSON API returned HTTP 402 x402 payment-required |

### Key-gated / manual entries (not runnable)

These stay in the manifest with `verified: false`, `runnable: false` and honest notes; no unsupported API claims are made:

- `birdeye` — documented `GET /wallet/v2/leaderboard` needs `X-API-KEY` + plan; old public `/trader-board` returned 404; schema not tested here.
- `gmgn` — web rank pages Cloudflare-403 to curl; official Agent API (`openapi.gmgn.ai`) requires `X-APIKEY` and was not tested.
- `debank` — `/ranking` is a net-worth/TVF social ranking, not DEX PnL; Cloud API requires a key and has no leaderboard endpoint.
- `arkham` — DEX leaderboard page exists (search-indexed) but returns Cloudflare 403 to curl; API is paid/x402 credits.
- `nansen` — smart-money/PnL leaderboard API needs `api-key` and a plan; keyless points leaderboard is not trading PnL.
- `dune` — export your own query to CSV/JSON via env key; see below.
- `solscan` — account leaderboard is holdings value, not DEX PnL; PRO API key required.
- `x-community`, `reddit-community`, `telegram-lists` — manual/public-preview curation only; respect platform ToS/rate limits; truncated addresses are never expanded without the linked explorer/API.
- `dexscreener`, `geckoterminal`, `dextools` — no keyless global wallet leaderboard endpoint confirmed; manual or pipeline-sourced candidates.

Keyed API entries added in round 6 are `kind: "json-api"` with `runnable: false`, `verified: false`, `requiresEnv` naming the environment variables, and `headersEnv` naming the header each variable populates (never values). Their endpoint/schema descriptions come from `research/leaderboard-datasets.md` and `research/leaderboard-web.md` and have **not** been live-verified with keys:

- `nansen-smart-money` (`POST https://api.nansen.ai/api/v1/smart-money/pnl-leaderboard`, `api-key` from `NANSEN_API_KEY`; request body/pagination not wired).
- `nansen-hyperliquid` (`POST https://api.nansen.ai/api/v1/perp-leaderboard`, `api-key` from `NANSEN_API_KEY`; `date.from`/`date.to` body not wired).
- `solanatracker-api` (`GET https://data.solanatracker.io/v2/pnl/leaderboard/top`, `x-api-key` from `SOLANATRACKER_API_KEY`; query params and `traders[]` mapping not wired).
- `vybe-top-traders` (`GET https://api.vybenetwork.xyz/v4/wallets/top-traders`, `X-API-Key` from `VYBE_API_KEY`; query params/mapping not wired).
- `birdeye-wallet-api` (`GET https://public-api.birdeye.so/wallet/v2/leaderboard`, `X-API-KEY` from `BIRDEYE_API_KEY`; paid plan required, schema not verified).
- `okx-smart-money-api` (`GET https://web3.okx.com/api/v6/dex/market/leaderboard/list`, `OK-ACCESS-KEY` from `OKX_API_KEY`; HMAC signing with `OKX_API_SECRET`/`OKX_API_PASSPHRASE` is required and is not implemented by plain header passthrough).

## Adapters

### File adapter (`src/sourcing/file-adapter.ts`)

Reads `.csv`, `.json`, and `.jsonl` / `.ndjson`.

- CSV: RFC-4180-style parser with BOM handling, quoted fields, escaped quotes, embedded commas/newlines, and CRLF. First non-empty row is the header.
- JSON: must be an array of records; a malformed whole file or non-array is a top-level CLI error.
- JSONL: blank lines skipped; a malformed line or non-object record becomes a per-row error and the rest of the file continues.

Column mapping (`FieldMapping`) accepts any canonical field name:

```
address, network, rank, pnlUsd, roiPct, volumeUsd, winRate, tradeCount, label, sourceUrl, observedAt
```

Mappings map a canonical field to a CSV column name or a JSON dot path (for example `wallet.address`, `stats.pnl`). Partial mappings fall back to built-in aliases:

| Field | Default aliases (first match wins) |
| --- | --- |
| `address` | `address`, `wallet`, `wallet_address`, `walletAddress`, `account`, `addr` |
| `network` | `network`, `chain`, `blockchain` |
| `rank` | `rank`, `position`, `leaderboard_rank` |
| `pnlUsd` | `pnlUsd`, `pnl_usd`, `pnl`, `profit_usd`, `profit`, `realized_pnl_usd` |
| `roiPct` | `roiPct`, `roi_pct`, `roi`, `roi_percent` |
| `volumeUsd` | `volumeUsd`, `volume_usd`, `volume`, `trading_volume_usd` |
| `winRate` | `winRate`, `win_rate`, `winrate` |
| `tradeCount` | `tradeCount`, `trade_count`, `trades`, `tx_count` |
| `label` | `label`, `name`, `tags` |
| `sourceUrl` | `sourceUrl`, `source_url`, `url` |
| `observedAt` | `observedAt`, `observed_at`, `timestamp`, `time`, `snapshot_at`, `as_of` |

Default alias matching is case-insensitive and ignores punctuation/underscores in headers. Explicit mapping entries use only the configured column/path.

Typed parsing:

- Numbers accept plain numbers, numeric strings, `$`, thousands commas, underscores/whitespace, accounting parentheses (`(1,200)` -> `-1200`), trailing `%`, and `K`/`M`/`B`/`T` suffixes.
- `winRate`: a `%` suffix or a value `> 1` is divided by 100; result must be 0..1.
- `roiPct`: percentage points as supplied (`12.5%` -> `12.5`); negative allowed.
- `observedAt`: ISO-8601 is canonicalized to UTC `toISOString()`; unix seconds stay a number; numeric milliseconds (`>= 1e12`) become ISO; never defaults to the current time.
- Missing optional columns/empty cells leave metrics `undefined`. Malformed values for a present cell reject that row with a field-specific `RowError`; other rows still parse.

Row error row numbers: CSV and JSON use the 1-based data record index; JSONL uses the physical 1-based line number. Paginated JSON-API row errors also carry `page`, and the markdown report renders it as `page N row M`. Whole-file errors (unreadable file, malformed JSON file) are CLI errors with a non-zero exit.

### JSON API adapter (`src/sourcing/json-api-adapter.ts`)

Driven by a manifest entry (or direct call):

- `url`, optional `jsonPath` dot-path (numeric segments index arrays), `mapping`, `method` (`GET`/`POST`, default `GET`), optional `body` for POST, `timeoutMs` (default 15000), `verified`, `confidence`.
- `headersEnv`: `{ "Header-Name": "ENV_VAR_NAME" }`. Only the environment variable name lives in the manifest; the value is read at fetch time. Missing/empty env variable is an error naming the variable, never a secret.
- `pagination`: optional bounded query-parameter loop:

  ```json
  {
    "pageParam": "pageNo",
    "start": 0,
    "pageSizeParam": "pageSize",
    "pageSize": 20,
    "maxPages": 3,
    "hasMorePath": "data.hasMore"
  }
  ```

  - `pageParam` (required): query parameter replaced with the page number.
  - `start` (default `0`): first page number; pages increment by 1.
  - `pageSize` (optional positive integer) / `pageSizeParam` (default `pageSize`): sets the page-size query parameter when configured.
  - `maxPages` (default `1`, hard cap `50`): maximum requests. Manifest validation rejects values above 50; the adapter additionally clamps direct specs to 50.
  - `hasMorePath` (optional dot path): continue only while the resolved value is truthy. Pagination also stops on an empty response page or a shape error. `jsonPath` applies to every page.
  - Every page is parsed independently; `RowError` entries gain a `page` field. Candidates from all pages are concatenated and deduped later by `mergeCandidates`.
  - Entries without `pagination` keep the exact single-request URL behavior. The four Binance Web3 entries configure `pageParam: pageNo`, `start: 0`, `pageSize: 20`, `maxPages: 3`; page 0 was live-verified, later pages rely on the documented `pageNo` parameter and duplicates merge.
- `parseJsonApiPayload(payload, spec)` is pure and separate from HTTP; it returns `{ candidates, errors }` and never throws for payload shape problems (missing `jsonPath`, non-array response, non-object rows).
- `fetchJsonApiSource(spec, { fetch, env })` handles headers, optional POST JSON body, timeout via `AbortController`, HTTP status errors (with response snippet capped at 200 chars), invalid JSON, and wraps network failures. Tests inject `fetch`; no live network is used in tests.
- `fetchJsonApiSource` also accepts `cache: { dir, ttlSeconds?, now? }` (used by the CLI `--cache-dir` flag): successful (2xx + JSON parseable + shape-valid) page payloads are stored per method+URL+body; request headers and secrets are never part of the key or cache file.

Exact live source manifest examples:

```json
{
  "id": "hyperliquid",
  "platform": "Hyperliquid official stats leaderboard",
  "network": "unknown",
  "kind": "json-api",
  "url": "https://stats-data.hyperliquid.xyz/Mainnet/leaderboard",
  "runnable": true,
  "requiresEnv": [],
  "fields": ["address", "label", "sourceUrl"],
  "caveats": "Perps only; ~40 MB JSON; Hyperliquid L1 EVM accounts map to unknown.",
  "verified": true,
  "jsonPath": "leaderboardRows",
  "mapping": { "address": "ethAddress", "label": "displayName" },
  "timeoutMs": 120000
}
```

```json
{
  "id": "orderly",
  "platform": "Orderly Network Public Info API",
  "network": "unknown",
  "kind": "json-api",
  "url": "https://api.orderly.org/v1/public/query",
  "runnable": true,
  "requiresEnv": [],
  "fields": ["address", "pnlUsd", "volumeUsd", "winRate", "tradeCount"],
  "caveats": "Perps only; zero-auth POST; 30-minute cache; cursor pagination not implemented.",
  "verified": true,
  "method": "POST",
  "body": { "type": "topAddresses", "symbol": "PERP_BTC_USDC", "sort_by": "pnl_7d", "limit": 50 },
  "jsonPath": "data.rows",
  "mapping": {
    "address": "address",
    "pnlUsd": "pnl_7d",
    "volumeUsd": "volume_7d",
    "winRate": "win_rate_7d",
    "tradeCount": "trade_count_24h"
  },
  "timeoutMs": 30000
}
```

```json
{
  "id": "binance-web3-solana",
  "platform": "Binance Web3 Leaderboard (Solana)",
  "network": "solana",
  "kind": "json-api",
  "url": "https://web3.binance.com/bapi/defi/v1/public/wallet-direct/market/leaderboard/query/ai?chainId=CT_501&period=30d&tag=ALL&sortBy=0&orderBy=0&pageNo=0&pageSize=20",
  "runnable": true,
  "requiresEnv": [],
  "fields": ["address", "label", "pnlUsd", "roiPct", "volumeUsd", "winRate", "tradeCount"],
  "caveats": "Undocumented public BAPI; fixed 30d/page 20; bounded pageNo 0..2.",
  "pagination": {
    "pageParam": "pageNo",
    "start": 0,
    "pageSizeParam": "pageSize",
    "pageSize": 20,
    "maxPages": 3
  },
  "verified": true,
  "jsonPath": "data.data",
  "mapping": {
    "address": "address",
    "label": "addressLabel",
    "pnlUsd": "realizedPnl",
    "roiPct": "realizedPnlPercent",
    "volumeUsd": "totalVolume",
    "winRate": "winRate",
    "tradeCount": "totalTxCnt"
  },
  "timeoutMs": 30000
}
```

### HTML adapter (`src/sourcing/html-adapter.ts`)

Manifest fields:

- `url` — required for a runnable HTML source.
- `network` — manifest network (`solana`, an EVM chain, `multi`, or `unknown`). It controls conservative candidate network resolution.
- `addressKind` — `evm` | `solana` | `auto` (omitted defaults to `auto`).
- `addressRegex?` — optional regex source; when it has a capture group, group 1 is used as the candidate string. Extracted strings still undergo strict address validation.
- `headersEnv?`, `timeoutMs?`, `verified?`, `confidence?` — same conventions as the JSON API adapter (headers come from env names, never stored secrets; HTTP/timeout errors match the JSON adapter).
- `table?` — optional HTML table metric extraction config. Keys are canonical fields (`rank`, `address`, `pnlUsd`, `roiPct`, `volumeUsd`, `winRate`, `tradeCount`, `label`; `address` required) and values are either a header name (case-insensitive) or a zero-based column index:

  ```json
  {
    "table": {
      "rank": "Rank",
      "address": "Wallet",
      "pnlUsd": "PnL (USD)",
      "roiPct": "ROI",
      "volumeUsd": "Volume",
      "winRate": "Win Rate",
      "tradeCount": "Trades",
      "label": "Name"
    }
  }
  ```

  When `table` is present, the adapter strips scripts/styles/comments as usual, parses simple SSR `<table><tr><td|th>` rows (nested tags are reduced to cell text, minimal HTML entities decoded, whitespace collapsed), and maps cells through the configured header names/indexes. When any mapping uses a header name, the first row of a table is the header; all-`<th>` rows are also skipped for index-only mappings. Table addresses still go through strict EVM / 32-byte Solana validation and the configured `network`/`addressKind`; missing or invalid addresses and invalid metric cells become per-row `RowError`s, while missing/empty cells leave that metric `undefined` (never invented). When `table` is absent, the existing address-scan behavior is unchanged. Header-based mappings skip tables whose header lacks the address column; if no table matches, a row-0 `RowError` is returned.

`parseHtmlAddresses(html, spec)` is pure and separate from `fetchHtmlSource(spec, { fetch, env, cache? })`:

- Before extraction, page noise is stripped: HTML comments, `<script>`, `<style>`, `<noscript>`, `<template>`, `<svg>`, `<head>`, and base64 `data:` URIs. Remaining markup (including `href`/`data-*` quoted attributes) is scanned.
- EVM matches require `0x` + exactly 40 hex with non-alphanumeric boundaries; addresses are lowercased. 64-hex tx hashes and over-long hex strings never match.
- Solana matches require base58 with non-alphanumeric boundaries that decodes to exactly 32 bytes; this rejects display-truncated strings (`GZetT…1J2vq`, `4G5Fqe...mcbNqu`), hex fragments, and base58-ish noise.
- Truncated addresses (`0x53D...AbB`, etc.) are never expanded; they are simply not extracted.
- Without `table`, unique `(network, address)` entries are kept in first-seen order; `rank` is the 1-based first-seen index, no metric fields are parsed, `sourceUrl` is the manifest URL, `observedAt` is `null`, and `confidence`/`verified` come from the manifest. Existing manifest HTML entries do not configure `table` (their column layouts were not verified live), so they continue to extract addresses/rank only; fixture tests cover table metric extraction.
- Network resolution: `evm` on a specific EVM chain -> that chain; `evm` on `multi`/`unknown` -> `unknown`; `solana` on `solana`/`multi`/`unknown` -> `solana`; `auto` runs both families in document order. A specific network filters out the other address family.
- Invalid specs (`addressKind` other than the three values, incompatible `network` + `addressKind`, invalid `addressRegex`) raise `HtmlError`.

Example HTML manifest entry:

```json
{
  "id": "thrive-photon",
  "platform": "Thrive.fi Photon leaderboard",
  "network": "solana",
  "kind": "html",
  "url": "https://thrive.fi/leaderboards/photon",
  "runnable": true,
  "requiresEnv": [],
  "fields": ["address", "rank", "sourceUrl"],
  "caveats": "Public SSR table; metrics not parsed; respect ToS/rate limits.",
  "verified": true,
  "addressKind": "solana",
  "confidence": 0.7
}
```

Per-source failures (HTTP errors, timeouts, missing env vars, invalid spec) are recorded in `sourceErrors` and the run continues with the other sources.

### Dune CSV / JSON workflow

Dune's API requires an API key and credits; the module never stores it. Export a query's results to CSV using the `X-DUNE-API-KEY` header populated from an environment variable:

```sh
export DUNE_API_KEY='...'   # do not commit; read from your shell/secret store
curl -sS \
  -H "X-DUNE-API-KEY: $DUNE_API_KEY" \
  "https://api.dune.com/api/v1/query/<query_id>/results/csv?limit=2000" \
  -o dune-export.csv
```

Then map the exported columns with `--config` (see `config/sourcing-dune-example.json`):

```json
{
  "sourceId": "dune-solana-copy-trade",
  "sourceUrl": "https://dune.com/sliceanalytics/solana-copy-trade-wallet-leaderboards-v2",
  "network": "solana",
  "verified": false,
  "confidence": 0.6,
  "mapping": {
    "address": "address",
    "pnlUsd": "total_pnl_30d",
    "roiPct": "total_roi_30d",
    "tradeCount": "trade_count_30d"
  }
}
```

Local fixture-style example (columns vary by query; map only the ones you export):

```sh
cat > /tmp/dune-fixture.csv <<'EOF'
address,total_pnl_30d,total_roi_30d,trade_count_30d
So11111111111111111111111111111111111111112,"$12,500",48.5,120
EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v,-250,-3.2,12
EOF
bun run tools/leaderboard.ts \
  --input /tmp/dune-fixture.csv \
  --config config/sourcing-dune-example.json \
  --network solana --min-trades 50 \
  --out /tmp/sourcing-dune-out
```

The existing file adapter loads exported CSV or JSON (`--input`); no Dune auth dependency or query is bundled.

## Manifest (`config/sourcing-sources.json`)

Top-level shape: `{ "version": 1, "sources": [...] }` (a bare array is also accepted). Each entry:

| Field | Required | Notes |
| --- | --- | --- |
| `id` | yes | Unique stable source id |
| `platform` | yes | Public platform/community name |
| `network` | yes | Engine network, alias, `"multi"`, or `"unknown"` |
| `kind` | yes | `file`, `json-api`, `html`, `manual` |
| `url` | no | Public page/endpoint; required for runnable `json-api` and `html` |
| `runnable` | yes | Only `json-api` and `html` may be runnable; local files use `--input` |
| `requiresEnv` | yes | Env var names the source needs (may be empty) |
| `fields` | yes | Candidate fields the source can provide |
| `caveats` | yes | Honest limitations/terms/auth notes |
| `verified` | yes | `true` only after endpoint/content and schema verification |
| `jsonPath`, `mapping`, `headersEnv`, `timeoutMs`, `confidence`, `method`, `body`, `pagination`, `notes` | no | JSON/file adapter configuration; no secret values |
| `addressKind`, `addressRegex`, `table` | no | HTML adapter configuration (`evm`/`solana`/`auto`, optional regex, optional table cell mapping) |

Manifest validation errors on duplicate ids, unknown kinds/networks/addressKind, missing required fields, bad mappings, runnable non-json-api/html, runnable json-api/html without URL, json-api/html with `requiresEnv` but no `headersEnv`, invalid `addressRegex`, incompatible `html` network/addressKind, `body` without `POST`, `pagination` on non-json-api or with unknown/invalid fields (`pageParam` required, `maxPages` 1..50), `table` on non-html or with unknown fields/missing `address`, or out-of-range confidence.

## Merge, scoring, and tiers

### Merge (`src/sourcing/merge.ts`)

Dedupe key: `(network, address)`, rendered canonically as `${network}:${address}`. The same EVM address on different networks remains separate; an `unknown`-network address does not merge with a chain-specific observation.

Per field across all observations:

| Field | Merge rule |
| --- | --- |
| `pnlUsd`, `roiPct`, `volumeUsd`, `winRate`, `tradeCount` | Maximum value (never summed) |
| `rank` | Minimum value (best rank) |
| `label` | Label from highest-priority observation (`verified` desc, `confidence` desc, `sourceId` asc, `sourceUrl` asc, recency desc) |
| `observedAt` | Latest timestamp by epoch; ties use source priority; serialized as supplied (ISO or unix seconds) |
| `confidence` | Maximum confidence |
| `verified` | True if any contributing source is verified |
| `sources` | One evidence entry per `sourceId`, sorted by `sourceId` |
| `sourceIds` / `sourceCount` | Distinct source ids, sorted / count |
| `raw` | One chosen raw record per `sourceId`, sorted by `sourceId` |

### Score formula

```
score = 5*min(sourceCount, 3)
      + 25*M(pnlUsd / 1_000_000)
      + 15*M(roiPct / 200)
      + 15*M(volumeUsd / 10_000_000)
      + 15*M(winRate)
      + 15*M(1 - log10(rank) / 4)
```

where `M(x) = 0.5` when the metric is missing, otherwise `clamp01(x)` (negative metrics clamp to 0). Score range is 0..100, rounded to 6 decimals. Missing metrics are neutral (half credit), so a candidate seen only on a leaderboard with no PnL/volume is not treated as having zero performance. Weights sum to 100 (sources 15, PnL 25, ROI 15, volume 15, win-rate 15, rank 15).

With `--ledger`, a separate on-chain score is computed from the joined ledger report:

```
onchainScore = 40*M(realizedPnlUsd / 1_000_000)
             + 25*M(winRate)
             + 20*clamp01(trades / 500)
             + 15*(realizedPnlComplete ? 1 : 0)
```

`winRate` is wins divided by closed positions that have a non-null `pnlUsd` (null when none are priced). When evidence is joined, `claimedScore` preserves the source-only score and `score = (claimedScore + onchainScore) / 2`, rounded to 6 decimals; candidates without ledger evidence keep their original score. This keeps claimed leaderboard metrics from alone carrying an unverified candidate to the top tier.

### Ordering and tiers

Output order and tier selection are deterministic: `score` descending, then `network` ascending (ASCII), then `address` ascending (ASCII).

`selectTiers` writes up to 10, 100, 1000, and 2000 canonical ids to `tier-10.txt`, `tier-100.txt`, `tier-1000.txt`, `tier-2000.txt`. Each file contains only `${network}:${address}` lines, one per line, with a trailing newline when non-empty; an empty selection produces an empty file. Tier files are selected after filters.

### Filters

Filters apply after merge and before tiers:

| Flag | Semantics |
| --- | --- |
| `--network <net[,net]>` | Keep listed networks (aliases accepted, `unknown` allowed; repeatable) |
| `--min-score <n>` | `score >= n`; `n` in 0..100 |
| `--min-pnl-usd <n>` | `pnlUsd >= n`; candidates missing `pnlUsd` are excluded |
| `--min-volume-usd <n>` | `volumeUsd >= n`; missing excluded |
| `--min-trades <n>` | `tradeCount >= n`; missing excluded |
| `--min-onchain-pnl-usd <n>` | joined ledger `realizedPnlUsd >= n`; missing ledger/pnl excluded |
| `--min-onchain-trades <n>` | joined ledger `trades >= n`; missing ledger excluded |
| `--require-onchain` | keep only candidates matched by `--ledger` |
| `--require-verified` | Keep only candidates with at least one verified source |

Missing metrics never satisfy a minimum threshold.

## How to run

Start with the manifest-driven runnable sources, then layer local exports and filters:

```sh
# 1) Live manifest run (performs network requests for runnable json-api/html entries)
bun run tools/leaderboard.ts \
  --manifest config/sourcing-sources.json \
  --out data/sourcing/live

# 2) Add a local CSV/JSON export (e.g. Dune) and narrow with filters
bun run tools/leaderboard.ts \
  --manifest config/sourcing-sources.json \
  --input /tmp/dune-fixture.csv \
  --config config/sourcing-dune-example.json \
  --network solana --min-trades 50 --min-pnl-usd 0 \
  --out data/sourcing/combined

# 3) Help (no network)
bun run tools/leaderboard.ts --manifest config/sourcing-sources.json --help

# 4) Reuse cached manifest responses (successful fetches only; default TTL 3600s)
bun run tools/leaderboard.ts \
  --manifest config/sourcing-sources.json \
  --cache-dir data/sourcing/cache --cache-ttl-seconds 3600 \
  --out data/sourcing/cached
```

## CLI

```
bun run tools/leaderboard.ts [options]
```

Source options:

- `--manifest <path>`: load a manifest. Runnable `json-api` and `html` entries are fetched; `manual`/`file` entries are listed in the report/summary. A manifest-only run with no runnable entries is valid and reports coverage with zero candidates.
- `--input <path>` (repeatable): CSV/JSON/JSONL export. Format is detected by extension (`.csv`, `.json`, `.jsonl`, `.ndjson`), then by leading `[`/`{`.
- `--config <path>`: JSON applied to `--input` files:

  ```json
  {
    "sourceId": "custom-csv",
    "sourceUrl": "https://example.test/list",
    "network": "eth",
    "verified": false,
    "confidence": 0.6,
    "mapping": { "address": "Wallet", "pnlUsd": "Profit USD" }
  }
  ```

  When multiple `--input` files are used, omit `sourceId` (each input's filename stem becomes its source id, e.g. `a.csv` -> `a`).
- `--out <dir>`: write artifacts.
- `--cache-dir <path>`: optional cache directory for manifest JSON-API/HTML HTTP fetches. Files are `<sha256>.json` keyed by method + URL + request body; entries store the parsed JSON payload or HTML text, version, key, kind, and `storedAt`. Header values/names are never stored or keyed. Only successful (2xx + parseable and shape-valid) responses are written; missing, malformed, mismatched, corrupted, or expired entries fall through to a refetch. Writes use a temp file + rename and are best-effort: a cache write failure does not drop fetched candidates or fail the source. Cache hits avoid the network request and header env lookup.
- `--cache-ttl-seconds <n>`: cache freshness window in seconds (default `3600`, `0` disables reads/writes). Requires `--cache-dir`; non-negative integer.
- `--ledger <path>`: join verified on-chain `ledger.jsonl` (or a single-line/pretty-printed JSON array or report object) from `tools/recon.ts ledger`. Matching is by canonical `(network, address)`; EVM addresses match case-insensitively. Joined candidates get an `onchain` field (`realizedPnlUsd`, `realizedPnlComplete`, `trades`, `positions`, `closedPositions`, `openPositions`, `winRate` over closed priced positions, `unmatchedOutflows`, `unpricedOutflows`, `score`) and `claimedScore`; `score` is combined 50/50 with `onchain.score`. Unmatched candidates stay unchanged. Malformed JSON fails cleanly; reports missing network/wallet are counted as `skipped`.

Common/other flags: `--help`/`-h`; filters above. Unknown flags, missing values, duplicate single-value flags, positional arguments, invalid numbers/networks, and missing files exit non-zero with a message on stderr prefixed `leaderboard:`.

### Outputs

Always printed to stdout: one compact JSON summary line:

```json
{"ok":true,"manifest":"config/sourcing-sources.json","inputs":[],"counts":{"candidatesFromSources":3,"mergedCandidates":3,"selectedCandidates":3,"rowErrors":0,"sourceErrors":1},"tiers":{"tier-10":3,"tier-100":3,"tier-1000":3,"tier-2000":3},"sources":[{"sourceId":"hyperliquid","kind":"json-api","candidateCount":1,"errorCount":0},{"sourceId":"html-fail","kind":"html","candidateCount":0,"errorCount":0,"error":"HTTP 503 ..."}],"out":"out","files":[...]}
```

With `--out <dir>`:

| File | Content |
| --- | --- |
| `candidates.jsonl` | Selected merged candidates, one JSON object per line, sorted deterministically |
| `sourcing-summary.json` | Version, inputs, manifest, filters, counts, tier sizes, source inventory, row/source errors |
| `sourcing-report.md` | Human-readable report: inputs, filters, counts, tier sizes, source table, manifest coverage, top 25 candidates, errors, scoring rationale |
| `tier-10.txt`, `tier-100.txt`, `tier-1000.txt`, `tier-2000.txt` | Canonical `${network}:${address}` ids, one per line |

Exit codes and error policy:

- Exit `1`: CLI/flag/config/manifest/input-file/output-write errors (clean stderr message).
- Exit `0`: run completed. Per-row errors and per-source failures (HTTP errors, timeouts, missing required env vars, invalid source spec) are recorded in `sourcing-summary.json`, `sourcing-report.md`, stdout `counts.rowErrors`/`counts.sourceErrors` and the per-source stdout `sources` list; other sources still contribute.

Secrets are never printed: manifest `headersEnv` stores only environment variable names, and error messages name the missing variable/header but never header values.

## Determinism

- No wall-clock timestamps or random ordering in outputs.
- Stable sorting: score desc, network asc, address asc; source ids/evidence sorted asc; JSON object fields built in fixed order.
- `observedAt` is preserved from input (ISO canonicalized to UTC, unix seconds kept numeric) or `null`.
- Re-running the same inputs with `--out dir1` and `--out dir2` produces byte-identical files.

## Caveats and rate limits

- Leaderboard metrics are self-reported by each source and may be denominated differently (realized vs unrealized PnL, different windows); merge keeps per-field maxima and never sums them, but consumers should treat cross-source metrics as leads, not accounting.
- Hyperliquid official stats: one ~40 MB JSON file; perps only; cache/range-fetch and do not poll repeatedly.
- Binance Web3 BAPI: undocumented public endpoint with no auth; max 20 rows/page; the four entries request `pageNo` 0..2 with `pageSize=20` (bounded by `maxPages: 3`). Page 0 was live-verified; later pages use the documented `pageNo` parameter and were not re-probed here. Duplicates across pages are deduped by merge; endpoint may change.
- Orderly: zero-auth documented API, 30-minute cache, limit 1–200; this manifest fixes `PERP_BTC_USDC`/`pnl_7d`/50 and does not paginate (its cursor pagination is still not implemented).
- HTML sources: public SSR pages can change layout or add anti-bot challenges; scrape politely with modest frequency, respect robots/ToS, and treat parsed rank as first-seen order only when `table` is not configured. With `table`, metrics come from the mapped cells and missing/invalid cells are omitted or reported as row errors. Some pages expose addresses only behind embedded JSON; the adapter strips scripts to avoid JS-bundle noise and only uses remaining markup/links.
- OKX's page API is x402-paywalled (HTTP 402); HTML extraction may break if OKX changes rendering.
- Dune exports consume API credits and require your own SQL/query schema; key-gated platforms (Birdeye, GMGN, DeBank, Arkham, Nansen, Solscan, DEXTools, SolanaTracker, Vybe, OKX Onchain OS) are not runnable until access and schema are verified. New keyed `json-api` entries record only env/header names and stay `runnable: false`.
- No cross-chain identity clustering: `(network, address)` is the identity unit.
- Public pages without a confirmed keyless API are manual/file inputs only; respect platform terms, rate limits, and privacy rules.
- Verification flags are conservative: `verified: true` only for sources whose URL and observed content/schema are recorded in research or re-probed on 2026-12-17.

## Testing

```sh
bun x tsc --noEmit
env -u ETHERSCAN_API_KEY -u HTTP_PROXY -u HTTPS_PROXY -u all_proxy -u ALL_PROXY \
  bun test test/sourcing*.test.ts
```

Tests cover file CSV/JSON/JSONL mapping, row-error isolation, json-api pure parsing and mocked fetch (headers, env, POST, HTTP/JSON/timeouts, pagination bounds/pageSize/hasMorePath/page errors, cache write/read/corruption/TTL and secret-free cache files), HTML pure extraction (EVM/Solana strict validation, quoted attributes, truncated rejection, noise stripping, auto ordering/network resolution, custom regex, table header/index extraction with nested tags/entities/missing-or-invalid cells/row errors), HTML mocked fetch/errors, manifest/config validation for html table config, json-api pagination, and keyed catalog entries, merge/dedupe, deterministic scoring/tiers, filters, CLI flag failures, `--cache-dir`/`--cache-ttl-seconds` cached reruns, mixed file+json-api+html mocked runs, per-source error isolation, determinism across runs, and secret non-leakage. No test performs live network access.
