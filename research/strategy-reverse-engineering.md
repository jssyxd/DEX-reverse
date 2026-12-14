# Strategy reverse engineering

Notes on reverse-engineering a trading strategy from its trade record, distilled
from a research conversation, and what DEX-reverse can take from it.

## What transfers to DEX-reverse

DEX-reverse profiles a wallet from its trades and classifies it as bot or
human. The reverse-engineering framework goes one step further: from a trade
record to a reproducible rule set. Three pieces transfer directly.

**Feature dimensions.** The "strategy fingerprint" is four groups. Time
behaviour, price and market state, position and risk management, and instrument
selection. DEX-reverse already measures two of them: hour-of-day spread
(`hourOfDayEntropy`) and size regularity (`sizeCv`, `sizeConcentration`). The
missing dimensions are holding-time distribution, add-to-position rules, and
stop or take-profit distance, all of which need a per-position reconstruction
that the store does not yet build. That is the concrete next feature extension.

**Reverse methodology.** The recommended loop is rule hypothesis, then match
scoring. Time match, direction match, and position-size match against the
original trades. This is the same idea as the existing threshold fit, but with
an explicit match-rate target instead of a labelled bot or human set. It would
let the classifier state not just "bot" but "bot whose entry rule is X".

**Overfitting discipline.** The framework stresses sample-out validation and
real costs, because a rule that reproduces the seen trades can still fail out of
sample. DEX-reverse fits thresholds on a labelled set (`tools/fit-thresholds.ts`);
a held-out match-rate metric is the natural next guard.

## Project resource requirements

Surveyed from each repository's README and dependency manifests, 2026-12-15.

| Project | Credential | Data needed | Hardware | Keyless path |
|---|---|---|---|---|
| 0xArchive Quant | `OXARCHIVE_API_KEY` (optional, only for `0xbt data pull`) | Hyperliquid + Lighter perp minute data | CPU only | Yes: HuggingFace sample Parquet + `queue-replay` fixtures |
| Model-Trader | `ANTHROPIC_API_KEY` (optional Claude layer) + Hyperliquid `api_private_key`/`wallet_address` (optional live executor) | Hyperliquid OHLCV, fetched keylessly from the public info endpoint | CPU only | Yes: the whole default scaffold/scan/paper-trade flow runs with zero keys |
| RD-Agent | Chat model key + embedding model key (OpenAI, DeepSeek, Azure OpenAI, or SiliconFlow) | Qlib China daily data at `~/.qlib/qlib_data/cn_data` | CPU enough, GPU optional; Linux + Docker required | No |
| hftbacktest | None for backtesting | Prepared tick / L2 / L3 book data as `.npz` | CPU (Numba + Rust) | Yes for backtesting |
| NautilusTrader | None for backtesting | Parquet catalog of tick / L1 / L2 / K-line | CPU | Yes for backtesting |
| vectorbt | None | OHLCV, auto-downloaded via Yahoo | CPU | Yes |

The blockers to attempting each on this machine:

1. RD-Agent is Linux-only and needs Docker plus two LLM keys. This workstation
   is Windows; it would run under WSL2 with an LLM key supplied.
2. 0xArchive needs an `OXARCHIVE_API_KEY` only to pull fresh market data; the
   sample-data and fixture paths are keyless and can be attempted now.
3. hftbacktest and NautilusTrader are keyless but need prepared market data,
   not bundled: tick or L2/L3 for the first, a Parquet catalog for the second.
4. Model-Trader and vectorbt can be attempted now with zero keys.
