# Field guide

What workers on this repository learn the hard way. Entries are short, dated,
and cite the path or the error string. Workers never edit this file; the
captain appends to it.

## 2026-12-14 — Herdr dispatch needs HERDR_ENV

`herd-dispatch doctor` on this machine answers
`{"ok": false, "error": "not inside a Herdr pane (HERDR_ENV!=1)"}`.
The `herdr` CLI is installed at `C:\Users\da\AppData\Local\Programs\Herdr\bin`
and is on PATH, but a session that was not started under it cannot spawn
workers through the script. Use the harness's own sub-agent mechanism instead.

## 2026-12-14 — python3 on PATH is the Windows Store stub

`python3` resolves to `C:\Users\da\AppData\Local\Microsoft\WindowsApps\python3.exe`
and exits 9009 without running anything. Use `python`
(`C:\Users\da\AppData\Local\Programs\Python\Python312\python.exe`) for scripts
that ship with a skill.

## 2026-12-14 — GeckoTerminal rate limit is burst 3 then 20 seconds

The free tier answers three calls, then every call gets HTTP 429 with
`{"status":{"error_code":429,...}}` for about twenty seconds, with no
`Retry-After` header. Parallel probing of several networks looks like every
network is broken when only the first three worked. The engine paces calls at
`GECKOTERMINAL_MIN_INTERVAL_MS` and closes the host for twenty seconds after
a 429; see `src/net/http.ts`.

## 2026-12-14 — RouteScan mainnet covers three chains only

`https://api.routescan.io/v2/network/mainnet/evm/{chainId}/etherscan/api`
answers for chain id 1 (Ethereum), 43114 (Avalanche) and 5000 (Mantle).
Every other chain id returns HTTP 200 with the body
`{"status":"0","message":"chain not supported","result":null}`, which reads as a
success unless the body is checked. The other network groups (`testnet`,
`staging`) do not add Base.
