# Chain coverage

What each public chain can be screened on, keylessly, and why.

Every row was checked by making the request. The commands are in the shell
history of the sessions that produced the reports beside this file.

## The short answer

Discovery works on every chain. History works on every chain through one of
two sources. The pair of them covers nine of the eleven chains that were
asked for, and the two that are left are not blocked by a missing key but by
a missing index.

| Chain | Discovery | History | USD price |
|---|---|---|---|
| Ethereum | GeckoTerminal | Blockscout | Blockscout or GeckoTerminal |
| Base | GeckoTerminal | Blockscout, public RPC | GeckoTerminal |
| BNB Chain | GeckoTerminal | public RPC | GeckoTerminal |
| Arbitrum | GeckoTerminal | public RPC | GeckoTerminal |
| Polygon | GeckoTerminal | public RPC or Blockscout | GeckoTerminal |
| Optimism | GeckoTerminal | Blockscout, public RPC | Blockscout or GeckoTerminal |
| Avalanche | GeckoTerminal | public RPC | GeckoTerminal |
| zkSync Era | GeckoTerminal | Blockscout | GeckoTerminal |
| Scroll | GeckoTerminal | Blockscout or public RPC | GeckoTerminal |
| Linea | GeckoTerminal | public RPC | GeckoTerminal |
| Celo | GeckoTerminal | Blockscout | GeckoTerminal |
| Solana | GeckoTerminal | Solana public RPC | GeckoTerminal |

## Discovery

GeckoTerminal answers for every chain tried, with no key. The two facts the
engine already relies on hold on all of them:

- The pool list paginates, 20 pools a page.
- The trades endpoint returns at most 300 records and its `page` parameter
  does not paginate. Pages 1, 2 and 3 returned the same records on every
  chain, with the same oldest timestamp.

The trade records carry the same fields on every chain, so the existing
adapter needs no change beyond the network name.

Two spellings bite. Polygon is `polygon_pos` and Avalanche is `avax`, not
`polygon` and `avalanche`. A network id that carries an address suffix, the
shape `polygon_pos_0xabc`, breaks the code that takes the address out of the
id by splitting on the first underscore.

No other keyless source names wallets. DEX Screener answers for a search, for
token profiles and for token boosts, but every one of them returns tokens,
pools or counts. GeckoTerminal's per pool trade list is the only source found
that puts a wallet address in the response.

## History

Blockscout runs one instance per chain and the list of them is in
`raw.githubusercontent.com/blockscout/chainscout/main/data/chains.json`, under
the explorers whose `hostedBy` is `blockscout`.

The address token transfers and the address transactions endpoints answer on
these hosts:

```
eth.blockscout.com         base.blockscout.com     polygon.blockscout.com
zksync.blockscout.com      celo.blockscout.com      explorer.optimism.io
scrollscan.com
```

Arbitrum's instance answers with HTTP 500 and 524, which is a broken server
rather than a block. The public RPC path covers it instead.

BNB Chain and Avalanche have no Blockscout instance at all. Their wildcards
answer with the literal body `default backend - 404`.

Two failure modes must be told apart, because they need different handling:

- HTTP 403 with the body `Just a moment...` and the header
  `Cf-Mitigated: challenge` is Cloudflare. It is intermittent: the same
  Base endpoint answered 200 and then 403 minutes apart. A retry with a
  pause gets through.
- HTTP 404 with the body `default backend - 404` is a missing instance. No
  retry will help.

The public RPC path is `eth_getLogs` with an explicit `address` filter on the
token contract and the Transfer topic. It answered on Base, Optimism,
Polygon, Avalanche and BNB. Two limits come with it: a request that would
return more than 20000 logs is refused with
`query exceeds max results 20000, retry with the range`, so the window has
to be cut down, and a request for a block that is more than a few thousand
back is refused as an archive request.

## The USD price

Blockscout serves the price of a token from `/api/v2/tokens/{address}` and
only Ethereum and Optimism answer it. On the other chains the same path
answers 404, and on Base and Polygon it is the endpoint that draws the
Cloudflare challenge rather than the address endpoints.

GeckoTerminal serves the price of a token from the pools it trades in. The
pool attributes carry `base_token_price_usd` and `quote_token_price_usd`,
and the token endpoint that lists the pools of one token answered 200 on
every chain tried. That makes GeckoTerminal the price source for every
chain, and it is already the discovery source, so no new host is introduced.

The price is the price of one whole token, so the engine's price lookups
need the token's decimals as well. GeckoTerminal does not return them.
Blockscout returns decimals on the chains whose token endpoint answers,
and the engine can fall back to the decimal count it already knows from the
transfer records, which carry the token's decimals.

## RouteScan

RouteScan is not usable for this project. Its Etherscan compatible API
answers for Ethereum, Avalanche, Mantle and Boba, and for nothing else that
was asked for. Base, BNB, Arbitrum, Polygon, Optimism, zkSync, Linea,
Scroll and Fantom all answer HTTP 200 with the body
`{"status":"0","message":"chain not supported","result":null}`, which reads
as a success unless the body is checked.

Its response shape is also the older Etherscan one, with flat field names
such as `timeStamp`, `from` and `tokenDecimal`, where the engine reads the
nested Blockscout shape. It has no token price without a key, and no endpoint
that names the traders of a pool.

The free tier allows two requests a second and ten thousand a day. It
answered forty concurrent requests without a 429.

## firecrawl

The `firecrawl/skills` repository is a catalogue of skill files, not
scrapers. Every skill it ships needs `FIRECRAWL_API_KEY` for the hosted
service, or `FIRECRAWL_API_URL` for a self hosted stack. There is no keyless
skill in it.

It is also the wrong shape of tool. The engine parses JSON from a documented
API, deterministically, over plain HTTP. Firecrawl turns HTML into markdown
or into a schema an LLM fills in, which would put a key, a per call cost and
a model in the middle of a path that is currently free and exact.

## Lightpanda and agent-browser

Lightpanda executes JavaScript, so it can read a page that needs it. It does
not get past a Cloudflare managed challenge. Against Base's Blockscout it
reported HTTP 403 with `err=BotChallenge` while plain curl got the same
403. A browser that cannot solve the challenge is not a way around it.

Lightpanda stays useful for a page that genuinely needs JavaScript and is
not behind a challenge. That is not the case for the endpoints this engine
reads.

## Solana synthesis

Two designs were explored in parallel and cross-judged. The base keeps one
identifier brand and one store, and makes the parsers chain-aware through a
total `ADDRESS_FORMATS` map keyed by the closed `Network` union, so a base58
`Address` for `eth` is unrepresentable and adding a chain without a format
row is a compile error. The cross-judge found one shared bug neither design
owned, and it is now fixed at the root: `upsertLeg` updates the amount on
conflict rather than letting the first writer's amount win, because discovery
amounts arrive as human decimals on both EVM and Solana while history
amounts are base units. Three grafts from the losing design landed: parse
base58 without lowercasing in the price source, keep native SOL (mint null)
distinct from wrapped SOL (So111...12), and skip failed signatures.

## Verified end to end

The engine was run over every chain in the registry on 2026-12-14, with
discovery, history and classification all using the real sources. The
verdicts below are from that run. A chain whose wallets came back
`insufficient` had too few trades to judge, which is the honest answer, not
a failure.

| Chain | Result |
|---|---|
| Ethereum | bot and insufficient |
| BNB Chain | insufficient (thin wallets) |
| Base | bot |
| Arbitrum | bot |
| Polygon | insufficient (thin wallets) |
| Optimism | bot |
| Avalanche | bot |
| zkSync Era | bot and human |
| Scroll | bot |
| Linea | bot and insufficient |
| Celo | bot and insufficient |
| Solana | human, bot, and insufficient |

Every chain returned paired trades, which means the discovery stage stored
both sides of the swaps and the history stage joined them.

## Solana

Solana is not an EVM chain and does not fit the engine's types. Its
addresses are base58, its transaction hash is a base58 signature, and its
block number is a slot. The `Address` and `TxHash` brands, the address
checks in `src/domain/ids.ts` and the Blockscout adapter all assume EVM.

Its history has a keyless source that works:
`api.mainnet-beta.solana.com` answers `getSignaturesForAddress` and
`getTransaction` with real data and no key. The free tier of
`solana-rpc.publicnode.com` answers but returns an empty array for
`getSignaturesForAddress`, which is useless for history.

The adapter in `src/sources/solana.ts` reads a wallet's signature list with
`getSignaturesForAddress`, recovers each movement from the pre and post token
balances of `getTransaction`, and diff's the wallet's lamports for native SOL.
The cursor is the `before` signature, and a per-instance memo shares one
`getTransaction` between the flow and transaction streams. The default
transport spaces calls and retries, because the public endpoint drops
connections under load. A reconstruction check against GeckoTerminal's trade
feed reproduced the exact base-unit amounts for a swap (`208583483351` units at
6 decimals is `208583.483351`).

Four issues found during the cross-chain run were fixed. Discovery amounts
were zero because GeckoTerminal reports human decimal strings with no decimals
field, and it truncates trailing zeros so the fraction length cannot be
inferred; `parseGeckoTrade` now yields a draft whose amounts stay human, and
`GeckoTerminal` resolves real decimals from the token endpoint (native coins
short-circuit a hard-coded decimals table) before scaling to base units. The
native SOL out-amount included the transaction fee, so `parseTransactionBalances`
now captures `meta.fee` and the fee payer (the first signer) and
`nativeSolMovement` subtracts the fee from an out movement. Native SOL and
EVM native coins were unpriced because `storeFlow` skipped `token === null`;
it now prices them under their native token address. The Solana walk fetched
one `getTransaction` per signature serially; it now runs a bounded
order-preserving worker pool. The same run surfaced that recent Solana
transactions are version 1, so the `getTransaction` call passes
`maxSupportedTransactionVersion: 1`.

The `export` command writes one wallet's detailed record to CSV, one row per
movement, from the rows the store already assembles.
