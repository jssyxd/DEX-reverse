# Firecrawl Skills — research findings

Date: 2026-12-14. All claims below were verified with live requests this session (URLs and observed output included). Anything not verified is marked `[INFERENCE]`.

## 1. What is in firecrawl/skills

`https://github.com/firecrawl/skills` (198 stars, ISC license) is a **distribution catalog**, not a codebase of scrapers. Its README says so explicitly: *"Every directory under `skills/` is a CI-synced mirror."* Each skill is a `SKILL.md` (Agent Skills format, https://agentskills.io) that teaches a coding agent how to drive the **Firecrawl CLI / REST API / MCP server**. There is no scraping engine in this repo — the actual work happens on Firecrawl's hosted API (`api.firecrawl.dev`) or a self-hosted Firecrawl deployment.

Catalog layout:

| Category | Path | Purpose | Source of truth |
|---|---|---|---|
| Core | `skills/core/` | Live web work during an agent session (search, scrape, crawl, map, interact, agent, monitor, parse, download) via the CLI | `firecrawl/cli` |
| Build | `skills/build/` | Integrating Firecrawl APIs into product code (SDKs, REST, endpoint selection, keys) | `firecrawl/firecrawl` |
| Workflows | `skills/workflows/` | End-to-end session recipes (lead gen, deep research, SEO audit, competitive intel…) | `firecrawl/firecrawl-workflows` |
| Alexandria | `skills/alexandria/` | 500+ generated ready-made data workflows (prospect lists, due diligence, market screens…) | alexandria.firecrawl.dev (generated) |

The 500+ `alexandria/*` entries are auto-generated "data workflows" that chain Firecrawl's hosted "Alexandria" tools — they are **not** free data sources; they are recipes that still execute through Firecrawl's paid API.

### Credential requirement (exact)

Every usage path requires a key. From `skills/build/firecrawl-build/SKILL.md` and `skills/build/firecrawl-build-onboarding/SKILL.md`:

```yaml
inputs:
  - name: FIRECRAWL_API_KEY   # required: true  (cloud usage)
  - name: FIRECRAWL_API_URL   # required: false (self-hosted base URL)
```

- **Cloud:** `FIRECRAWL_API_KEY=fc-...` (obtained at firecrawl.dev/app). Required for every scrape/search/interact call.
- **Self-hosted:** `FIRECRAWL_API_URL=https://your-instance` — this is the only "keyless" path, and it is keyless only in the sense of "no `fc-` cloud key". You must run Firecrawl's own Docker stack (Redis + a Playwright browser worker) yourself. That is a heavy dependency, not a drop-in.
- The bundled MCP server (`.mcp.json`) hard-wires `FIRECRAWL_API_KEY`.

**There is no keyless cloud path, and no skill that runs without a key.** The README prerequisites state: *"A Firecrawl account or self-hosted Firecrawl deployment. API key stored in FIRECRAWL_API_KEY for cloud usage."*

Free tier: Firecrawl offers a free credit allowance on the hosted API, but it still requires creating an account and an API key, and it is metered in credits (`--query` costs 5 extra credits; PDFs cost 1 credit/page). `[INFERENCE]` the free tier is on the order of 500 credits/month — not verified; the key dependency alone rules it out for this project regardless.

## 2. Is Firecrawl useful for this project?

**No. It is the wrong tool, and I am saying so plainly rather than inventing a use.**

The project (from `src/domain/types.ts`, `src/sources/adapters.ts`) needs:

- Structured JSON from block-explorer APIs (Blockscout v2 REST, `https://eth.blockscout.com/api/v2/...`) and GeckoTerminal (`https://api.geckoterminal.com/api/v2`). These are **already JSON APIs** fetched over plain HTTP with `bun fetch`; the adapters parse the JSON defensively into `PoolSnapshot` / `TradeTick` / `TxTick` / `FlowTick`.
- Occasionally a JavaScript-capable browser for pages that challenge a plain request.

Firecrawl's value proposition is: turn **HTML pages** into markdown or LLM-extracted structured JSON (`--schema`), plus browser interaction (`interact`), search, and crawling. That does not map to this project:

1. **It adds an API key + a per-credit cost** to a project whose hard requirement is "key-free public sources". Every Firecrawl call needs `FIRECRAWL_API_KEY` (cloud) or a self-hosted Docker stack.
2. **LLM/schema extraction of JSON APIs is strictly worse** than parsing the JSON directly: it is non-deterministic, costs credits, and the project already has deterministic `parseBlockscoutTransfer`/`parseGeckoTrade` etc. You would be routing a JSON response through an LLM to get back fields you could `jq`/`JSON.parse` for free.
3. **It does not solve the actual blocker.** The only place this project needs a "browser" is pages that challenge plain requests — i.e. Cloudflare Turnstile. Firecrawl markets "stealth"/anti-bot proxying for some pages, but I did not see any guarantee or evidence in the repo that it bypasses Cloudflare-managed challenges on block-explorer APIs, and it would be a paid gamble. (See §3: the real blocker is Cloudflare, and lightpanda — which the project already has — also fails it, so firecrawl's browser would likely fail it too.)

Where Firecrawl *would* be appropriate (not this project): scraping a human-readable HTML page into markdown, or doing a one-off "go find pages matching X" web search during research. This project is an automated, deterministic, keyless pipeline against JSON APIs — the exact opposite.

## 3. Keyless JS-capable fetch for challenge-blocked pages (lightpanda test)

Tool: `C:/Users/da/.local/bin/lightpanda` (version command is `lightpanda version`, not `--version`). Commands: `fetch`, `run`, `agent`, `mcp`, `serve` (CDP), `completion`, `help`.

### The real blocker, isolated

`base.blockscout.com`'s **HTML homepage is served server-side and returns fine to plain curl** (HTTP 200, full Next.js `<title>Base Mainnet blockchain explorer…`). But the **JSON API** the project actually needs is behind a Cloudflare managed challenge:

```bash
curl -sS --max-time 20 "https://base.blockscout.com/api/v2/addresses/0x0000000000000000000000000000000000000000/transactions"
# → <!DOCTYPE html><html ...><title>Just a moment...</title>
#   meta name="robots" content="noindex,nofollow"
#   ... challenges.cloudflare.com ...
```

Contrast with Ethereum, which works keylessly today:

```bash
curl -sS "https://eth.blockscout.com/api/v2/stats"
# → {"average_block_time":1.2e4,"coin_image":"...","coin_price":"1468.23", ...}
```

So `eth.blockscout.com` API is open; `base.blockscout.com` API is Cloudflare-challenged.

### Does lightpanda get through? No.

```bash
C:/Users/da/.local/bin/lightpanda fetch "https://base.blockscout.com/api/v2/stats" --json
```

Observed output (key lines):

```
$level=warn $msg="bot challenge" url=https://base.blockscout.com/api/v2/stats status=403 provider=cloudflare
{"url":"https://base.blockscout.com/api/v2/stats","http_status":403, ...
 "headers":[..., {"name":"cf-mitigated","value":"challenge"}, ...]}
```

**lightpanda does NOT pass the Cloudflare managed challenge.** It executes JS, but the result is HTTP 403 with `cf-mitigated: challenge`. Lightpanda is a JS *renderer*, not a bot-detection bypass. It helps for pages that need JS to render content but do not run a bot challenge; it does not help against Cloudflare Turnstile / managed challenges.

### Conclusion for the implementer

- The blocker is **Cloudflare**, not "no JS". Neither curl nor lightpanda passes it.
- The fix is **not** a browser (lightpanda, firecrawl, agent-browser all will hit the same 403 wall unless they solve Turnstile). The fix is to find a **Base data endpoint that is not Cloudflare-challenged**: a different Blockscout instance/host for Base, or a mirror. `eth.blockscout.com` proves Blockscout's API itself is fine keylessly; only the `base.` subdomain is protected.
- lightpanda remains a valid keyless JS-fetch tool for genuinely JS-rendered (non-Cloudflare) pages. Command pattern: `lightpanda fetch "<url>" --dump markdown` or `--json`.

## 4. Firecrawl skills — keyless or not (one line each)

Core (all require `FIRECRAWL_API_KEY` / self-hosted URL — **none keyless**):

- `firecrawl` (CLI umbrella) — not keyless.
- `firecrawl-scrape` — single-page / batch / schema extraction; not keyless.
- `firecrawl-search` — web + domain/semantic-tool search; not keyless.
- `firecrawl-crawl` — multi-page crawl; not keyless.
- `firecrawl-map` — sitemap of URLs; not keyless.
- `firecrawl-interact` — browser click/fill/paginate on a scraped page; not keyless.
- `firecrawl-agent` — AI-driven extraction; not keyless.
- `firecrawl-monitor` — scheduled re-scrapes; not keyless.
- `firecrawl-parse` — document parsing; not keyless.
- `firecrawl-download` — bulk site download; not keyless.
- `firecrawl-research-index` / `firecrawl-developer-index` — Firecrawl-hosted paper/dev-doc indexes; not keyless.

Build (all require `FIRECRAWL_API_KEY`, self-hosted optional):

- `firecrawl-build` — umbrella; not keyless.
- `firecrawl-build-onboarding` — gets the key into `.env`; the key itself is the point, not keyless.
- `firecrawl-build-scrape` / `-search` / `-interact` — REST/SDK integrations; not keyless.

Workflows (`firecrawl-lead-gen`, `-deep-research`, `-seo-audit`, `-competitive-intel`, …) — session recipes over the CLI; not keyless.

Alexandria (500+ generated workflows) — chain Firecrawl-hosted "Alexandria" data tools; not keyless (and not independent data sources).

**Net: zero keyless skills.** The only nominally "keyless" mode is self-hosting Firecrawl's Docker stack and pointing `FIRECRAWL_API_URL` at it — a heavy dependency, not a keyless public source.

## 5. What I could not reach

- **Firecrawl's exact free-tier credit count / pricing** — requires an account; not verified. Irrelevant to the verdict since the key dependency and metered cost already disqualify it.
- **Whether Firecrawl's "stealth" mode bypasses Cloudflare Turnstile on block explorers** — I did not make a paid Firecrawl call (no key), so I cannot claim it works or fails. I can only report that the repo makes no guarantee about it and that it would be a paid, non-deterministic dependency for the one thing the project needs.
- No other Base Blockscout host was probed (that is BlockscoutChains / RouteScanResearch scope).

## Field-guide surprise worth recording

`base.blockscout.com` HTML works via curl but its `/api/v2/*` JSON is Cloudflare-challenged (403 "Just a moment…", `cf-mitigated: challenge`), while `eth.blockscout.com/api/v2/*` is open and keyless. This asymmetry means "just add another `BLOCKSCOUT_HOSTS` entry for `base`" will silently break against Cloudflare — the implementer must find an unchallenged Base endpoint.
