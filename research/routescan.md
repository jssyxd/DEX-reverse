# RouteScan as a keyless multi-chain data source

Researched 2026-12-14. Every claim below is backed by a live request made this
session; URLs and observed responses are quoted inline. Keyless (no API key)
only, per the hard rules.

## TL;DR for the implementer

RouteScan is **not** a viable multi-chain source for this project's target
chains. Its keyless (free) tier covers **only Ethereum (1), Avalanche C-Chain
(43114), Mantle (5000) and Boba Ethereum (288)** — plus ~16 niche/partner
chains and testnets. None of Base, BNB, Arbitrum, Polygon, Optimism, zkSync,
Linea, Scroll, Fantom, or Polygon zkEVM is served, and there is no Solana
(route is EVM-only). The token-price (`exchange_rate`) equivalent requires a
**paid plan**. The only net gain over the existing Blockscout adapter is
Avalanche C-Chain, and that requires a brand-new field parser (RouteScan uses
Etherscan-style flat field names, not Blockscout's nested `from.hash` /
`total.value` / `token.address_hash` shape).

## 1. Chain coverage

Etherscan-compatible base URL pattern (as given) is correct:

```
https://api.routescan.io/v2/network/mainnet/evm/{chainId}/etherscan/api?module=account&action=...
```

`{chainId}` is the "Routescan chain id". The authoritative supported-chain
list (from `https://docs.routescan.io/llms-full.txt`, "Supported chains"
section) is:

Mainnet (20): Ethereum `1`, Avalanche C-Chain `43114`, Mantle `5000`,
FIFA Blockchain `13322`, Chiliz `88888`, Beam `4337`, GUNZ `43419`, Hemi `43111`,
Henesys `68414`, Boba Ethereum `288`, Nibiru `6900`, Dexalot `432204`,
PHASE `1015_2` (note suffix), Redbelly `151`, StraitsX `5566`, Numine `8021`,
Numbers `10507`, PLAYA3ULL `3011`, Titan `84358`, Apertum `2786`.

Testnet (10): Hoodi, Sepolia, Fuji, Chiliz Spicy, Beam, Hemi, Boba Sepolia,
Nibiru Testnet-2, Dexalot, Redbelly Testnet.

### Verdict per requested chain id (tested with `action=txlist`, address `0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045`)

| chainId | chain | verdict |
|---|---|---|
| 1 | Ethereum | **SUPPORTED** — `{"status":"1","message":"OK","result":[{"blockNumber":"302086", ...}]}` |
| 8453 | Base | `{"status":"0","message":"chain not supported","result":null}` |
| 56 | BNB | `{"status":"0","message":"chain not supported","result":null}` |
| 42161 | Arbitrum | `{"status":"0","message":"chain not supported","result":null}` |
| 137 | Polygon | `{"status":"0","message":"chain not supported","result":null}` |
| 10 | Optimism | `{"status":"0","message":"chain not supported","result":null}` |
| 43114 | Avalanche | **SUPPORTED** — real txlist result |
| 324 | zkSync | `{"status":"0","message":"chain not supported","result":null}` |
| 59144 | Linea | `{"status":"0","message":"chain not supported","result":null}` |
| 534352 | Scroll | `{"status":"0","message":"chain not supported","result":null}` |
| 1101 | Polygon zkEVM | `{"status":"0","message":"chain not supported","result":null}` |
| 250 | Fantom | `{"status":"0","message":"chain not supported","result":null}` |

The native Data API (`/v2/network/mainnet/evm/{chainId}/blocks`) has the same
coverage: `288` and `5000` return blocks; `42161`, `81457` (Blast), `80094`
(Berachain), `8453`, `56`, `10`, `137` all return
`{"statusCode":400,"code":"NO_BLOCKCHAINS_FOR_PARAMS",...}`. So Blast/Berachain,
which RouteScan markets and operates explorers for, are **not** in the keyless
API — they sit behind the paid Blockscout-compatible API.

`{chainId}=all` is supported (multichain query) with `includedChainIds` /
`excludedChainIds` / `ecosystem` filters.

## 2. Etherscan-compatible actions (tested on Ethereum chainId 1, and spot-checked on 43114)

| action | result |
|---|---|
| `txlist` | **works** — full tx list |
| `tokentx` | **works** — ERC-20 token transfers |
| `tokennfttx` | **works** — NFT transfers |
| `txlistinternal` | **works** — internal transactions ARE available (confirmed on 1 and 43114) |
| `balance` | **works** — `{"status":"1","message":"OK","result":"5952855237836157667"}` |
| `stats&action=ethprice` | **works** — native coin price: `{"ethusd":"1484.17", ...}` |
| `stats&action=tokenprice` | **NOT supported** — `{"status":"0","message":"NOTOK","result":"Error! Missing Or invalid Action name"}` |

All of txlist / tokentx / tokennfttx / txlistinternal / balance returned valid
data. No "not supported" was hit except `tokenprice`.

## 3. Fields the engine needs vs. what RouteScan returns

The engine (`src/sources/adapters.ts`) reads Blockscout-v2 field names. RouteScan
returns **Etherscan-style flat fields** on the etherscan-compatible API, and
**flat camelCase** on the native API. Neither matches; a new parser is required.

### Etherscan `txlist` item (real, Ethereum)

```json
{"blockNumber":"26618351","blockHash":"0x1542...","timeStamp":"1797129035",
 "hash":"0x80a1...","nonce":"66","transactionIndex":"187",
 "from":"0xd25c...","to":"0xd8da...","value":"2136829810190272",
 "gas":"39793","gasPrice":"50328206","input":"0x4372...","methodId":"0x43726561",
 "functionName":"","contractAddress":"","cumulativeGasUsed":"19285660",
 "txreceipt_status":"1","gasUsed":"25320","confirmations":"9207","isError":"0"}
```

Engine `TxTick` field mapping:

| engine field | present? | note |
|---|---|---|
| `hash` | ✓ | `hash` |
| `timestamp` | ✓ (renamed) | `timeStamp` (unix string), not `timestamp` |
| `method` / `decoded_input.method_call` | partial | `functionName` (usually empty for unverified callee) and `methodId` (4-byte selector); no `decoded_input` |
| `nonce` | ✓ | `nonce` |
| `value` | ✓ | `value` (wei string) |
| `fee.value` | ✗ | only `gasPrice` (wei) and `gasUsed`; no `.value` object |
| `max_fee_per_gas` | ✗ | **absent** from txlist |
| `status` | ✗ | `isError` (`0`/`1`) and `txreceipt_status` (`1`), no `status` boolean |

### Etherscan `tokentx` item (real, Ethereum)

```json
{"blockNumber":"26627513","timeStamp":"1797239219","hash":"0x73f0...",
 "nonce":"406","from":"0x7b0d...","contractAddress":"0xae42...",
 "to":"0xd8da...","value":"215288904358640120118","tokenName":"Ten Commandments",
 "tokenSymbol":"CMD","tokenDecimal":"18","transactionIndex":"342",
 "gas":"989169","gasPrice":"189622408","gasUsed":"733849", ...}
```

Engine `FlowTick` field mapping:

| engine field | present? | note |
|---|---|---|
| `block_number` | ✓ | `blockNumber` |
| `timestamp` | ✓ | `timeStamp` (unix string) |
| `transaction_hash` | ✓ | `hash` |
| `from.hash` | ✓ (renamed) | flat `from` (string) |
| `to.hash` | ✓ (renamed) | flat `to` (string) |
| `total.value` | ✓ (renamed) | flat `value` (token-unit decimal string) |
| `total.decimals` | ✗ | no `total` object; use `tokenDecimal` |
| `token.address_hash` | ✓ (renamed) | `contractAddress` |
| `token.symbol` | ✓ | `tokenSymbol` |
| `token.decimals` | ✓ | `tokenDecimal` |

### Native API (alternative, cleaner multi-chain shape)

Native `/address/{address}/transactions?limit=1` (Ethereum) item:

```json
{"type":"evm_tx","id":"0x80a1...","chainId":"1","timestamp":"2026-12-13T02:30:35.000Z",
 "blockNumber":26618351,"blockHash":"0x1542...","from":"0xd25c...","to":"0xd8da...",
 "value":"2136829810190272","index":187,"status":true,"methodId":"0x43726561",
 "gasUsed":"25320","gasPrice":"50328206","gasLimit":"39793","burnedFees":"1274310175920"}
```

Native `/address/{address}/erc20-transfers?limit=1` item:

```json
{"chainId":"1","blockNumber":26627513,"txHash":"0x73f0...","logIndex":1201,
 "from":"0x7b0d...","to":"0xd8da...","createdAt":"2026-12-14T09:06:59.000Z",
 "timestamp":"2026-12-14T09:06:59.000Z","amount":"215288904358640120118",
 "tokenAddress":"0xAe42...","tokenName":"Ten Commandments","tokenSymbol":"CMD",
 "tokenDecimals":18}
```

Native transactions **lack `nonce`**, `max_fee_per_gas`, and a decoded method
name (only `methodId`), but give `status` (boolean) and `burnedFees`. Native
transfers carry `amount`/`tokenDecimals` (not `total.value`/`total.decimals`).

Native internal-operations endpoint
`/address/{address}/internal-operations` also works (item has `from`, `to`,
`value`, `type:"CALL"`, `status:true`).

### Pagination cursor

- **Etherscan-compatible**: page/offset (`page`, `offset`, `sort`) — not a
  cursor. Cap `offset` (Etherscan-style). No `next` token.
- **Native**: cursor-paginated via a `link` object:
  `{"link":{"next":"/v2/...&next=<opaque-token>","nextToken":"<opaque-token>","prevToken":"..."}}`.
  Pass `link.nextToken` back as the `next` query param. `limit` default 25,
  max 100.

### Token price (`exchange_rate`) equivalent

The engine's Blockscout `tokenInfo` reads `/api/v2/tokens/{address}` →
`exchange_rate`. RouteScan's equivalent:

- **Blockscout-compatible** `https://blockscout.routescan.io/{chainId}/api/v2/tokens/{address}`
  returns `exchange_rate` — but is **paid-plan only**. Without a key:
  `HTTP 401 {"message":"A paid Routescan API key is required"}`.
- **Etherscan `tokenprice`**: not supported (see §2).
- **Etherscan `ethprice`**: native coin price only (`ethusd`), no per-token.
- **Native `erc20` / `top-erc20` lists**: each item carries `price` and
  `marketCap` keylessly — but there is **no single-address filter** (no `q` or
  address param), so resolving one arbitrary token's price means paging the
  list. `top-erc20` sorts by `marketCap`, `holders`, etc.

Conclusion: there is no clean keyless single-token price endpoint; USD price
per token is only comfortably reachable via the paid Blockscout-compatible API
or GeckoTerminal (already used).

## 4. Top traders / discovery endpoint

**There is no "top traders by volume" endpoint.** The full native API (99 paths,
OpenAPI at `https://api.routescan.io/v2/documentation/json`) has nothing that
ranks addresses by trade activity. Closest:

- `GET /v2/network/{networkId}/evm/{chainId}/erc20/{address}/holders` — holders
  ranked by **balance**, item `{chainId, address, balance, percentage}`. Not
  trade volume.
- `GET /v2/network/{networkId}/evm/{chainId}/erc20-swaps` — DEX swap stream,
  filterable by `token` / `tokenIn` / `tokenOut` / `timestampFrom` / `timestampTo`,
  cursor-paginated. Item fields: `chainId, txHash, timestamp, price, pool, dex,
  tokenIn, tokenOut, tokenInQty, tokenOutQty, tokenInDecimals, tokenOutDecimals,
  sourceDeployer`. **No trader `from`/`to` address** — only `txHash` (and the
  pool `dex`/`pool`). To get the trader you must resolve each `txHash` → `from`
  via the transactions endpoint (N extra calls). `dex` is the DEX factory/router
  address (e.g. `0x1F98431c8aD98523631AE4a59f267346ea31F984` = Uniswap V3 factory).

So the discovery stage's "top traders of a token/pool" is **not** directly
served; you could approximate it by streaming `erc20-swaps` filtered by token
and aggregating `txHash→from`, but that is an N+1 join, not a ranked list.

## 5. Rate limits and failure modes

Official limits (`docs.routescan.io/plans-and-limits/rate-limits`):

| plan | req/s | calls/day | key |
|---|---|---|---|
| Free (Keyless) | 2 | 10,000 | none |
| Free (Registered) | 5 | 100,000 | required |
| Standard | 10 | 200,000 | required |

The Blockscout-compatible API counts against the same limits but is paid-only.

Self-report endpoint `GET /v2/rate-limit-status` (and `/v2/evm/{chainId}/rate-limit-status`):

```json
{"status":"ok","tpsLimit":{"count":0,"max":2},"requestLimit":{"count":0,"max":10000},"apiKey":"missing"}
```

**429 not observed.** I fired 40 concurrent requests in a single second (and a
12-request rapid sequential burst); every one returned `HTTP 200`. The service
is Cloudflare-fronted (`Server: cloudflare`, `CF-Ray` header). I could not
confirm the `Retry-After` header because no 429 was produced — the docs only
say "Respect the Retry-After header when it is present." The counters in
`rate-limit-status` stayed at `count:0` throughout, so the 2 req/s limit is
either not strictly edge-enforced or keyed off something other than what I
triggered. Treat 2 req/s / 10k calls/day as the safe budget.

Failure modes seen:
- Unsupported chain: `HTTP 200` body `{"status":"0","message":"chain not supported","result":null}` (etherscan API), or `HTTP 400 {"statusCode":400,"code":"NO_BLOCKCHAINS_FOR_PARAMS",...}` (native).
- Bad action: `HTTP 200` `{"status":"0","message":"NOTOK","result":"Error! Missing Or invalid Action name"}`.
- Paid-only endpoint: `HTTP 401 {"message":"A paid Routescan API key is required"}`.
- Unknown path: `HTTP 404 {"statusCode":404,"code":"notfound",...}`.

## What was NOT tested

- Archive RPC (`/evm/{chainId}` JSON-RPC) — out of scope (not indexed data).
- Paid/registered tiers — no API key used anywhere.
- The 16 niche mainnet chains beyond Ethereum/Avalanche/Mantle/Boba (verified
  the list from docs; only `1`, `43114`, `288`, `5000` exercised live).
- Solana — RouteScan is EVM/X/P chain only; no Solana surface exists.

## Environment surprise

`https://routescan.io/chains` and `https://docs.routescan.io/api/etherscan`
return an **AWS WAF JavaScript challenge** (`challenge.js`, token-based) to
plain HTTP/reader, so the supported-chains page is not directly fetchable that
way. The same content is available plain-text at
`https://docs.routescan.io/llms-full.txt` (works without JS) and the OpenAPI at
`https://api.routescan.io/v2/documentation/json`. Use those instead of the
marketing pages.
