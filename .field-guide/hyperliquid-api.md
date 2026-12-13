# Hyperliquid API field guide

Append-only. Short dated entries with paths, commands and error strings. No opinions.

## 2026-12-13 — Info endpoint basics

- `POST https://api.hyperliquid.xyz/info`, JSON body with a `type` field. No key, no signature.
- `{"type":"meta"}` returns `universe` with `name`, `szDecimals`, `maxLeverage`, `marginTableId`.
- `{"type":"perpDexs"}` returns HIP-3 dex list. Assets in a HIP-3 dex appear in fills as
  `xyz:<ASSET>`, e.g. `xyz:SKHX`, `xyz:NVDA`. Mainnet-native coins have no prefix.
- `{"type":"userRole","user":addr}` returns `{"role":"user"}`; a non-user address still resolves.

## 2026-12-13 — Leaderboard file

- `GET https://stats-data.hyperliquid.xyz/Mainnet/leaderboard` returns ~39.5 MB.
- Shape: `{"leaderboardRows": [ {ethAddress, accountValue, prize, displayName, windowPerformances}, ... ]}`.
  47861 rows as of 2026-12-13.
- `windowPerformances` is a LIST of `[key, {...}]` pairs, not an object. Keys:
  `day`, `week`, `month`, `allTime`. Inner keys: `pnl`, `roi`, `vlm` (all strings).
- No query parameters, no pagination: always a full download (~10 s).
- `vlm` is traded notional per window. It is NOT a trade count and NOT a fill count.
- **`vlm` is 0 for most rows.** Measured 2026-12-13 on 47861 rows: 27900 have
  `month.vlm == 0`, and 2085 of those still have `month.pnl != 0`. A wallet with
  zero volume and non-zero PnL holds a position and its PnL is mark-to-market,
  not trading profit. So `vlm == 0` means "did not trade in this window", not
  "missing data". `vlm / account_value` is therefore NOT a reliable turnover
  ratio for the majority of rows; treat a zero-vlm row as a non-trader and
  exclude it from a trading-strategy screen rather than as a zero-turnover trader.

## 2026-12-13 — userFills ordering and the position chain

- `{"type":"userFills","user":addr}` returns at most 2000 fills, newest first.
  The 2000 cap is a truncation, not a filter: a high-frequency account can return
  2000 fills covering a few hours.
- `{"type":"userFillsByTime","user":addr,"startTime":ms}` returns fills ascending from
  `startTime`, also capped at 2000 per call. Page forward by `startTime = last_time + 1`.
  Using `startTime` far in the past returns the OLDEST 2000 in the window.
- **Ordering rule that matters:** within one millisecond the API returns newest-first.
  To get a stable ascending timeline, sort by `(time, -api_index)` — reversing the
  API index inside a timestamp group. Sorting by `tid` instead silently mis-orders
  same-ms fills and breaks the position chain.
- **Position chain invariant (verified, 7028 transitions, 0 mismatches):**
  for consecutive fills of the same coin, ascending in time,
  `next.startPosition == prev.startPosition + delta(prev)`, where
  `delta = +sz` for `Open Long` and `Close Short`, `-sz` for `Close Long` and `Open Short`.
  Verified on 0xecb63caa..., 0x7fdafde5..., 0x5b5d5120..., 0xb83de012...
- `dir` values seen: `Open Long`, `Close Long`, `Open Short`, `Close Short`,
  `Long > Short`, `Short > Long`, `Buy`, `Sell`, `Spot Dust Conversion`.
- `side` is `A` (sell) or `B` (buy). `startPosition` is signed: negative is short.
- `fee` is negative on the wire (a cost). `closedPnl` is realised PnL for the closed part.
- **The API rounds `startPosition` to about 5 significant digits.** A position of
  -45282246.0 is reported as -45282000.0. So the chain invariant must be checked
  with a RELATIVE tolerance (1e-4), not an absolute one. With an absolute 1e-6
  tolerance, 3 of 12142 transitions on a real wallet look broken when they are
  only rounding.
- **Pagination must resume at the newest timestamp, not newest + 1.** A page can
  stop in the middle of a group of fills that share a millisecond. Measured on
  0x45d26f28...: one page ended with 1 of 4 same-millisecond LIT fills and
  `cursor = newest + 1` silently dropped the other 3, which then showed up as a
  false position-chain gap. Resuming at `newest` re-fetches them and a `tid`
  set removes the duplicates.
- `coin` for spot dust conversion is a pair like `PURR/USDC`.

## 2026-12-13 — Multi-address wallets

- A leaderboard address can be an OPERATOR running several linked wallets.
  `userNonFundingLedgerUpdates` for 0xd47587702a91731dc1089b5db0932cf820151a91
  shows `send` rows to and from other addresses (0xb2f7374b..., 0x6b9e7731...)
  inside the same window. Each linked address has its own fills, so the
  position chain of ONE address breaks where the operator moved size to
  another. That break is real, not a pagination bug.
- Consequence: a chain gap is not proof of a dropped fill. It can mean the
  operator moved the position to a sibling address. To see the whole
  operation, follow the `send`/`receive` links and merge the addresses.
- `clearinghouseState` with `"dex": "xyz"` returns `assetPositions: []` for
  HIP-3 assets on an address with no open position there, and the same
  `userFillsByTime` result with and without the `dex` field.

## 2026-12-13 — Other read endpoints

- `{"type":"userFunding","user":addr,"startTime":ms}` returns funding payments, capped
  at 500 per call. `delta.usdc` is signed, `delta.fundingRate` the rate, `delta.coin` the asset.
  Use it to separate trading PnL from funding carry.
  The cap bites hard: funding is paid HOURLY PER COIN, so a wallet holding 39
  coins produces 504 rows in one day. Measured on 0xf5d81a135f756ca16544e53c20fc20643ec3ad53:
  one day of funding fills the 500-row cap, and 7 days fetched a day at a time
  returns 3500 rows where one 7-day request returns 500. A window must be
  paged until the endpoint returns FEWER than 500 rows, de-duplicating on
  (time, coin); the next startTime is the last returned timestamp.
- The API omits some fills outright. On 0xb695651daa495f59dd2725c6fe98322d8b51a92d
  a fill of exactly 40.0 BTC is missing from a narrow `userFillsByTime` query
  as well as from the paged one, and the ledger shows no transfer in that
  window. A position change with no matching fill is therefore not always a
  pagination bug.
- `{"type":"userNonFundingLedgerUpdates","user":addr,"startTime":ms}` returns deposits,
  withdrawals and transfers. `delta.type` in `withdraw`, `deposit`, `internalTransfer`.
- `{"type":"clearinghouseState","user":addr}` returns live positions and margin.
- `{"type":"candleSnapshot","req":{"coin":"BTC","interval":"1h","startTime":ms,"endTime":ms}}`
  returns candles; without `interval` it returns 422.

## 2026-12-13 — Worker dispatch on this machine

- `codex` and `pi` CLIs are NOT authenticated here: `codex exec` fails with
  "Not logged in. Run `codex login` or set CODEX_API_KEY.", and pi's stored
  minimax-cn key returns HTTP 401 "invalid api key". Do not dispatch them.
- `omp` IS authenticated and works as a herdr worker kind. Spawn with
  `--kind omp --args "--model minimax-code-cn/MiniMax-M3"`. `omp` has no entry
  in the dispatcher's MODEL_FLAG map, so the model must go through `--args`.
  Working providers: `minimax-code-cn` (MiniMax-M2 .. M4) and `deepseek`.
- A long multi-line brief delivered with `--message-file` lands in the omp
  composer as an unsubmitted paste; the worker never starts and the job reports
  `agent_prompt_stalled` / `delivery: unconfirmed`. Fix: `herdr pane send-keys
  <pane> Enter` once after the assign, then the worker starts. A short one-line
  message delivers fine.
- Worker names are global across herdr workspaces. A name already used in
  another workspace (e.g. `features`) makes `assign` refuse with "live agent
  named 'features' already exists". Use distinct names.
- `herdr pane read <PANE_ID> --source visible` shows the TUI; the plain
  `herdr pane read <PANE_ID>` returned only a stray "%" and was useless.
- `herd-dispatch watch` requires `--timeout <= 60000`.

## 2026-12-13 — Environment

- The project directory is a mount that does not support symlinks (`os error 95`).
  `uv venv` fails there. Put the venv outside the mount and set
  `UV_PROJECT_ENVIRONMENT=/home/da/.venvs/birdeye`, `UV_LINK_MODE=copy`,
  `UV_CACHE_DIR=/home/da/.cache/uv`.

## 2026-12-13 — `userFunding` pagination

- `endTime` IS honoured: every returned row had `time <= endTime` even when
  the range spanned 7 days. The old note that it is ignored is wrong.
- A response holds at most 500 rows and they are the OLDEST 500 rows of the
  window. A window is therefore complete exactly when the response is short
  of 500; a 500-row response may still be cut at its old end.
- Resume at the LAST timestamp returned, not at `last + 1`. A page can stop
  inside the payments that share one timestamp; re-issuing at that timestamp
  returns the whole group, and the rows already seen are dropped on
  `(time, coin)`.
- A timestamp holding more than 500 payments cannot be fetched at all: every
  request from that timestamp returns the same first 500 rows.
- Measured on 0xf5d81a135f756ca16544e53c20fc20643ec3ad53 (39 coins): 6 129
  payments over 7 days, 168 hourly timestamps, 33-39 rows per timestamp,
  `sum(delta.usdc) = 930.695137`. A single 7-day request returned 500 rows
  (8.2 %), the oldest 14 hours only.
- Cross-check: the union of 168 one-hour requests (`startTime == endTime ==
  hour`) equals the paged result exactly, same rows and same sum. An hourly
  request returns the whole group of that hour.
- Capture: `tests/fixtures/funding_7d.json` (6 129 rows, one week).

## 2026-12-13 — The proxy can block every host, not just the API

Symptom: every HTTPS request from the sandbox fails with
`ssl.SSLEOFError: [SSL: UNEXPECTED_EOF_WHILE_READING]`, including the
`{"type":"meta"}` payload, which costs one unit of the weight budget and
cannot be rate limited. Retrying does not help.

Cause: it is not the Hyperliquid API. The sandbox runs Clash Verge in TUN
mode, so every domain resolves into the fake-IP range `198.18.0.0/15` and
every connection goes through the local proxy. When the selected node is
dead, the TLS handshake dies at the proxy and the error looks like a
network failure. Unsetting `HTTPS_PROXY` does not help, because TUN mode
captures the traffic anyway.

Check the node before blaming the API:

    curl -s --unix-socket /run/clash-verge-service/users/1000/verge-mihomo.sock \
      "http://localhost/proxies/<node>/delay?timeout=5000&url=https%3A%2F%2Fwww.gstatic.com%2Fgenerate_204"

A `{"message":"Timeout"}` means the node's upstream is down. The `DIRECT`
path can still work, and switching the selector to `DIRECT` restores the
API:

    curl -s -X PUT --unix-socket /run/clash-verge-service/users/1000/verge-mihomo.sock \
      -H 'Content-Type: application/json' -d '{"name":"DIRECT"}' \
      "http://localhost/proxies/<selector>"

`scripts/probe_nodes.py` in this repository lists the nodes and their
delays, read-only.

Consequence for the scanner: a long run of `userFillsByTime` requests can
trip this, and it looks like a transient API error. The client now waits
longer on a connection error (`min(90, 10 * 2**attempt)` seconds) and
reuses the connection between requests instead of making a fresh TLS
handshake for each one.

## 2026-12-13 — `cloid`, `twapId`, and what a fill count really counts

- Every fill row carries `oid` (integer order id) and `twapId`. `cloid` (the
  client order id, a 32-hex string such as `0x00000000000000000000001798037066`)
  is present on some wallets and ABSENT from the row on others, so read it with
  a default rather than by key.
  - `tests/fixtures/fills_bobbybigsize.json`: 2000 fills, `cloid` on all 2000,
    `twapId` null on all 2000.
  - `tests/fixtures/fills_whale_sweep.json` (0x15a4f009bb324a3fb9e36137136b201e3fe0dfdb):
    2000 fills, no `cloid` key at all, `twapId` null on all 2000. That wallet's
    rows also carry a `liquidation` key.
- **`oid` groups fills into orders, and one order can be hundreds of fills.**
  Measured on the whale capture: 2000 fills, 20 distinct `oid`, 2000 distinct
  `tid`, 1016.23 hours of span; the largest single order produced 296 fills,
  all in one millisecond, one coin, one side, all `crossed: true`.
- Fills of one order do not always share a millisecond. In the bobbybigsize
  capture the largest order (16 fills) spans 11 distinct timestamps, so the
  order's time has to be taken as its EARLIEST fill, not from any shared
  timestamp.
- Consequence for any rate: 2000 fills over 5 active days is 400 fills a day
  for a wallet that placed 20 orders in 42 days (0.47 orders a day). A fill
  rate measures how the book was matched; an order rate measures how often the
  wallet acted.
