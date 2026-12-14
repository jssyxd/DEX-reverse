# Blockscout as a keyless multi-chain data source

Verified live on 2026-12-14 with `curl` (and `lightpanda` for the challenge test). Every claim below is backed by a request made this session; the probe script is at `scratch-blockscout/probe.ts`.

## What the engine actually reads

From `src/sources/adapters.ts` (`BLOCKSCOUT_HOSTS`, `parseBlockscoutTransfer`, `parseBlockscoutTransaction`, `Blockscout.tokenInfo`):

| Endpoint | Fields read |
|---|---|
| `/addresses/{addr}/token-transfers` | `from.hash`, `to.hash`, `token.address_hash`, `token.symbol`, `token.decimals`, `total.value`, `total.decimals`, `transaction_hash`, `block_number`, `timestamp` |
| `/addresses/{addr}/transactions` | `decoded_input.method_call` (fallback `method`), `hash`, `block_number`, `timestamp`, `nonce`, `max_fee_per_gas` |
| `/addresses/{addr}` | `is_contract`, `ens_domain_name`, `public_tags` |
| `/tokens/{token}` | `exchange_rate` (USD), `decimals` |

Pagination is keyset on `next_page_params.index` + `next_page_params.block_number` (`buildUrl` drops every other cursor field).

`BLOCKSCOUT_HOSTS` currently maps only `eth`. The `Network` union is `["eth","bsc","base","arbitrum"]`.

## 1. Host per chain

The authoritative list of Blockscout-hosted instances is the Chainscout data file (`https://raw.githubusercontent.com/blockscout/chainscout/main/data/chains.json`, each entry's `explorers[].hostedBy == "blockscout"`), cross-checked against `https://docs.blockscout.com/devs/blockscout-api`. I verified every host below by calling `GET /api/v2/stats`.

| Chain | Blockscout host | Verdict |
|---|---|---|
| Ethereum | `https://eth.blockscout.com` | **200 works** |
| Base | `https://base.blockscout.com` | **403 Cloudflare challenge** |
| BNB Chain | — (no instance) | **404 `default backend - 404`** |
| Arbitrum | `https://arbitrum.blockscout.com` | **403 Cloudflare challenge** |
| Polygon | `https://polygon.blockscout.com` | **403 Cloudflare challenge** |
| Optimism | `https://optimism.blockscout.com` → 301 → `https://explorer.optimism.io` | **works** (200) |
| Avalanche | — (no instance) | **404** |
| zkSync | `https://zksync.blockscout.com` | **200 works** |
| Scroll | `https://scroll.blockscout.com` → 301 → `https://scrollscan.com` | **works** (200) |
| Linea | — (no instance) | **404** |
| Polygon zkEVM | — (no instance) | **404** |
| Gnosis | `https://gnosis.blockscout.com` → 301 → `https://gnosisscan.io` | **403 Cloudflare challenge** |
| Celo | `https://celo.blockscout.com` | **200 works** |
| Fantom | — (no instance) | **404** |
| Mantle | — (no instance) | **404** |
| Blast | — (no instance) | **404** |

Summary: **5 keyless hosts work** (eth, optimism, zksync, scroll, celo), **4 are Cloudflare-challenged** (base, arbitrum, polygon, gnosis), **7 have no Blockscout instance at all** (bsc, avalanche, linea, zkevm, fantom, mantle, blast — these chains use Etherscan-family explorers, e.g. BscScan/Snowtrace, which are not Blockscout and not keyless).

`*.blockscout.com` is a wildcard; a chain with no instance resolves and returns `default backend - 404` rather than a DNS failure, so a 404 here is not a transient error.

## 2. Endpoint matrix (5 working hosts)

Tested every endpoint on eth, optimism, zksync, scroll, celo. USDC was the probe token; a first holder from `/tokens/{token}/holders` was the probe wallet.

| Endpoint | eth | optimism | zksync | scroll | celo |
|---|---|---|---|---|---|
| `/addresses/{addr}/token-transfers` | ✅ 200, paged | ✅ 200 | ✅ 200 | ✅ 200, paged | ✅ 200 |
| `/addresses/{addr}/transactions` | ✅ 200, paged | ✅ 200 | ✅ 200 (0 items) | ✅ 200, paged | ✅ 200 |
| `/addresses/{addr}/internal-transactions` | ✅ 200 | ✅ 200 | ⚠️ 200 (0 items) | ✅ 200 | ✅ 200 |
| `/addresses/{addr}` | ✅ | ✅ | ✅ | ✅ | ✅ |
| `/tokens/{token}` | ✅ rate+dec | ✅ | ✅ (rate null) | ✅ | ✅ |
| `/tokens/{token}/holders` | ✅ 50 items | ✅ | ✅ | ✅ | ✅ |
| `/transactions/{tx}/token-transfers` | ✅ 200 | ✅ 200 | ✅ 200 | ✅ 200 | ✅ 200 |

`next_page_params` for **token-transfers** is `{index, block_number}` on all hosts, exactly what the engine expects.

`next_page_params` for **transactions** is **richer on eth**: `{index, value, hash, inserted_at, block_number, fee}`. I confirmed that sending only `index` + `block_number` still pages correctly (page 2 returned a distinct set of 50 txs, first hash `0x75f5f83683` vs page-1 `0x80a1efc769`), and that the full cursor returns the identical page. So the engine's `buildUrl` (which drops the extra fields) is correct for both endpoints.

## 3. Field differences vs Ethereum

- **`decoded_input.method_call`** — present and populated on **all** chains, but only for interactions with ABI-known/verified contracts. For CREATE deploys and unknown contracts, `decoded_input` is `null` and `method` is a raw hex selector (e.g. `0x43726561`). This is data quality, not a chain gap: eth.blockscout.com decoded 4/50 of Vitalik's txs (ENS `setContenthash(bytes32,bytes)`), while `explorer.optimism.io` decoded 50/50 of the Uniswap V3 `SwapRouter` txs (`exactInputSingle((...) params)`). The engine's `method ?? rawMethod` fallback already handles this.
- **`token.decimals`** — populated on all hosts, but as a **string** (`"6"`, `"18"`), not a number. `toInt()` in the engine handles it.
- **`exchange_rate`** — populated on all hosts, but **can be null per-token**: on zksync, USDC `0x3355…aaf4` returns `exchange_rate: null` while WETH `0x5AEa…9a91` returns `"1467.4125…"`. Not a chain-wide gap.
- **`ens_domain_name`** — present everywhere, always `null` off-Ethereum (ENS only exists on mainnet).
- **`public_tags`** — structurally present (`[]`) on all hosts but **empty in every sample**, including Binance hot wallet `0x28C6…1d60` (its `name` and `metadata` are also `null`). Blockscout tagging is far sparser than Etherscan's; do not rely on `public_tags` to classify a wallet.

## 4. Failure signatures (memorise these)

- **Cloudflare bot challenge** — HTTP `403`, header `Cf-Mitigated: challenge`, body begins:
  `<!DOCTYPE html><html lang="en-US"><head><title>Just a moment...`. `lightpanda` is also blocked: it logs `bot challenge … status=403 provider=cloudflare` and returns `err=BotChallenge`. A plain headless client cannot pass this; only a full JS-capable browser that solves the managed challenge (agent-browser) might.
- **No instance** — HTTP `404`, body literally `default backend - 404` (the wildcard ingress has no backend for that subdomain).

## What I did not test

- agent-browser bypass of the Cloudflare challenge (only curl + lightpanda were tried; both blocked).
- Solana (base58 addresses, no Blockscout — confirmed out of scope by `src/domain/types.ts`).
- `api.blockscout.com` aggregator (`?chain_id=…&apikey=proapi_…`) — needs an API key, so it violates the keyless rule.
- zksync `/internal-transactions` with a contract address (the tested EOA holder returned 0 items; whether zkSync indexes internal calls at all is undetermined).

## Key takeaway for the implementer

Only 5 chains can be wired keylessly today (`eth`, `optimism`, `zksync`, `scroll`, `celo` — note Optimism/Scroll redirect off `*.blockscout.com` to `explorer.optimism.io`/`scrollscan.com`; follow the 301 or hardcode the final host). **Base and Arbitrum — two of the four chains already in the `Network` union — are behind Cloudflare and return 403 to both curl and lightpanda**, so they are not keyless-usable via Blockscout without a real browser or a different source. **BNB (also in the union) has no Blockscout instance at all.**
