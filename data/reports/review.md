# Adversarial review — `hlscan` (Hyperliquid wallet scanner)

**Reviewer role.** Read-only review of the scan pipeline; nothing in `src/` or `tests/`
was modified by this review.

**Reviewed snapshot.** `/home/da/桌面/iflow/birdEye` @ `07a1cfd847b66f4c078c1ae370a1a9c9b6836fec`
plus the uncommitted working-tree state of 2026-12-13 ~05:00 (`api.py`, `classify.py`,
`cli.py`, `features.py`, `leaderboard.py`, `lifecycle.py`, `pipeline.py`, `types.py`).
The tree moved during the review (another agent was working in it), so **every finding
below was re-verified against the current tree @ `51c8ec48954c6cddfb2d7c3e893392bdcfbc9353`**;
where a defect has since been fixed upstream it is moved to
[Fixed since the reviewed snapshot](#fixed-since-the-reviewed-snapshot).

**How to reproduce.** The verification driver used throughout is
`/home/da/.cache/hlreview/verify.py` (outside the repo), run with:

```
cd /home/da/桌面/iflow/birdEye && source .env.sh
/home/da/.venvs/birdeye/bin/python -u /home/da/.cache/hlreview/verify.py
```

Live-API probes hit `https://api.hyperliquid.xyz/info` directly. `tests/fixtures/fills_bobbybigsize.json`
(2 000 real fills) and `tests/fixtures/fills_spotdust.json` are the on-disk fixtures.

**Severity scale.** `BLOCKER` = the pipeline emits a wrong headline number silently.
`MAJOR` = the number/verdict is wrong or unsupported for a realistic wallet.
`MINOR` = cosmetic, dead code, or a latent trap.

---

## BLOCKER

### 1. `api.py` · `HyperliquidAPI.funding` — the API's 500-row cap silently truncates funding

**File / function.** `src/hlscan/api.py`, `HyperliquidAPI.funding`, lines 244–284
(`window_ms = self._funding_window_ms` at 258, request loop at 263–282).

**What is wrong.** `userFunding` returns **at most 500 rows per request**. `funding()`
works around the overlap problem by asking for narrow, non-overlapping windows
(7 days by default) and de-duplicating on `(time, coin)`. It never checks whether a
window came back *at* the cap, so any window that would have produced more than 500
rows is silently cut at 500. The docstring asserts "A week keeps the row count far
below the 500-row cap for any realistic wallet" — that is false for any wallet holding
more than ~2 coins continuously (funding is paid hourly per coin: 3 coins x 24 h x 7 d
= 504 rows).

Consequence: `features.funding_pnl` and `features.funding_share_of_pnl` are wrong, and
the `funding_carry` archetype (`classify._archetype`, gated on
`funding_share_of_pnl > 0.7`) is unreachable or wrong — precisely the wallets the brief
cares about (long-horizon, multi-coin, carry-heavy).

**Evidence.**

```
$ cd /home/da/桌面/iflow/birdEye && source .env.sh
$ /home/da/.venvs/birdeye/bin/python -u -   # addr = 0xf5d81a135f756ca16544e53c20fc20643ec3ad53
raw userFunding over 1 day: rows=500 (API cap=500) coins=39 sum=-13.757433
api.funding(7d) -> rows=500 distinct funding timestamps=15 sum=843.015965
same 7 days fetched one day at a time -> rows=3500
```

One **day** of funding for this wallet already fills the 500-row cap (39 coins).
`api.funding(7d)` therefore captures 500 of the 3 500 rows the same 7 days actually
contain — **14 % of the funding history**, covering only the oldest funding timestamp
of the window. `pipeline.analyse_address` calls `api.funding(address, start)` over a
90-day window (`pipeline.py:51`, `_default_window_days() = 90`), i.e. 13 windows of
7 days, each truncated at 500 rows: ~6 500 rows captured out of ~45 000.

**Fix.** Page until the endpoint returns fewer than 500 rows, de-duplicating on
`(time, coin)` — `startTime` must be re-issued at the last returned timestamp and the
same `(time, coin)` rows dropped. Alternatively, shrink the window adaptively until
the response is under the cap. In either case, assert `len(raw) < 500` and raise (or
record a note) when the cap was hit, instead of silently accepting a truncated window.

---

## MAJOR

### 2. `classify.py` — "no data" is scored as positive evidence, and the sample gate lets it through

**File / function.** `src/hlscan/classify.py`: sample gate at lines 62–63 and
1000–1016; `_sig_short_hold` (416–428), `_sig_scripted_size_cv` (430–442),
`_sig_clustered_hours` (617–629); `_archetype` market-maker branch.

**What is wrong.** The gate is `n_trades < MIN_TRADES_FOR_VERDICT **and**
n_fills < MIN_FILLS_FOR_VERDICT` — so a wallet with **0 reconstructed trades and 2 000
fills** passes it. The signals then read the "no data" sentinel `0.0` as a *measurement*:

* `median_hold_hours = 0.0` (no trades) -> `_ramp_down(0, 0.5, 2.0) = 1.0` -> "sub-hour
  holds read as scalping" at **100 % evidence**;
* `size_cv = 0.0` (empty sample) -> "a scripted book sizes repeatedly and identically"
  at **100 % evidence**;
* `hour_entropy = 0.0` (no trade openings) -> "activity bunches into part of the day"
  at **100 % evidence**;
* `trades_per_active_day = 0` -> "a handful of round trips a day is manual pacing" at
  **100 % evidence** (on the human side — the same absence of trades is evidence for
  *both* hypotheses).

`features.py` documents "Empty input yields an all-zero set", but `classify` cannot
distinguish an all-zero set from a measured zero.

**Evidence.** Real fixture (2 000 fills, 11 coins, 1 UTC day, 0 closed round trips,
0 chain gaps):

```
$ /home/da/.venvs/birdeye/bin/python -u /home/da/.cache/hlreview/verify.py    # V1 + V2
fixture: 2000 fills, 0 reconstructed trades, 0 gaps
label=hybrid bot=55.0 human=48.6 archetype=market_maker confidence=0.64
   - machine: fills_per_active_day=2000/day vs >=200/day ... [evidence 100%]
   - machine: median_hold_hours=0h vs <=0.5h — sub-hour holds read as scalping, not manual trading [evidence 100%]
   - machine: size_cv=0 vs <=0.15 — a scripted book sizes repeatedly and identically [evidence 100%]
   - human: trades_per_active_day=0/day vs <=5/day — a handful of round trips a day is manual pacing [evidence 100%]
   - human: hour_entropy=0 bits vs <=2.5 bits — activity bunches into part of the day [evidence 100%]
   - archetype market_maker: 2000 fills/day, size_cv=0, median hold 0h — a quoting loop that never sizes differently
```

A wallet that never closed a position is published as **"hybrid" with 64 % confidence
and the archetype "market_maker"**, on the strength of numbers that do not exist.

**Fix.** Make "no data" unmeasurable rather than zero. Either (a) have
`compute_features` emit `None`/NaN for every statistic that needs at least one trade
and have `classify` drop those signals (it already drops non-finite features via
`_finite`), or (b) require `n_trades >= MIN_TRADES_FOR_VERDICT` for any
hold/size/entropy signal, and refuse to emit a `market_maker` / `scalping_bot`
archetype without trades. The archetype branch must not be reachable with
`n_trades == 0`.

---

### 3. `classify.py` — every reason string quotes the *far* threshold while the signal fires at the *near* one

**File / function.** `src/hlscan/classify.py`, all ramping signal evaluators:
`_sig_fills_per_active_day` (388), `_sig_trades_per_active_day` (402),
`_sig_short_hold` (416), `_sig_scripted_size_cv` (430), `_sig_uniform_hours` (444),
`_sig_bar_close_clustering` (458), `_sig_grid_spacing` (472),
`_sig_metronomic_intervals` (486), `_sig_coin_concentration` (500),
`_sig_pnl_kurtosis_tail` (514), `_sig_long_hold` (551), `_sig_variable_size_cv` (601),
`_sig_clustered_hours` (617).

**What is wrong.** Each signal ramps between a *no-evidence* bound and a
*full-evidence* bound, but the reason string prints only the full-evidence bound as if
it were the comparison. The module's own design rule says a fired signal "names the
observed value and the threshold it was compared against"; the threshold it was
actually compared against is the other end of the ramp. The emitted prose therefore
**asserts a comparison the numbers do not support** — and the `[evidence N%]` suffix
does not repair it, because N% is computed from the ramp, not from the claim.

**Evidence.** Each case below is a single field changed on an otherwise neutral
`FeatureSet`; the value is deliberately just past the *firing* threshold and far from
the threshold the string quotes.

```
$ /home/da/.venvs/birdeye/bin/python -u /home/da/.cache/hlreview/verify.py    # V3
--- scripted_size_cv {'size_cv': 0.49}
   machine: size_cv=0.49 vs <=0.15 — a scripted book sizes repeatedly and identically [evidence 3%]
--- variable_size_cv {'size_cv': 0.16}
   machine: size_cv=0.16 vs <=0.15 — a scripted book sizes repeatedly and identically [evidence 97%]
   human:  size_cv=0.16 vs >=0.5  — position sizes vary with the operator's state of mind [evidence 3%]
--- uniform_hours {'hour_entropy': 3.05}
   machine: hour_entropy=3.05 bits vs >=4 bits (4.32 = perfectly uniform) — nobody is awake for all of it [evidence 5%]
--- clustered_hours {'hour_entropy': 3.45}
   human: hour_entropy=3.45 bits vs <=2.5 bits — activity bunches into part of the day [evidence 5%]
--- bar_close_clustering {'bar_close_ratio': 0.21}
   machine: bar_close_ratio=0.21 vs >=0.6 — fills cluster on bar closes, i.e. indicator-driven entries [evidence 2%]
--- metronomic_intervals {'fill_interval_cv': 0.14}
   machine: fill_interval_cv=0.14 vs <=0.02 — the fill cadence is metronomic [evidence 8%]
--- coin_concentration {'coin_concentration': 0.41}
   machine: coin_concentration=0.41 vs >=0.8 — one coin carries the whole book [evidence 2%]
--- pnl_kurtosis_tail {'pnl_kurtosis': 8.5}
   machine: pnl_kurtosis=8.5 vs >=25 — a handful of outsized wins dominate the PnL distribution [evidence 3%]
--- long_hold {'median_hold_hours': 2.1}
   human: median_hold_hours=2.1h vs >=12h — hours-to-days holds read as manual [evidence 1%]
```

Read as prose, every one of those lines is false: `0.49` is not `<= 0.15`,
`3.05` is not `>= 4`, `0.21` is not `>= 0.6`, `0.14` is not `<= 0.02`, `8.5` is not
`>= 25`, `2.1` is not `>= 12`. A report that quotes these lines as evidence — and
the CLI prints them verbatim into `data/reports/*.md` — states the opposite of what
the numbers say.

**Fix.** Print the interval the value actually falls in, e.g.
`size_cv=0.49 (scripted <=0.15, no evidence >=0.5; 3 % of the way in)` — or print the
bound the signal *crossed* (`zero_at` for a ramp-up, `full_at` for a ramp-down)
together with the full-evidence bound. Never assert a comparison the value fails.

---

### 4. `cli.py` — `--addresses` is applied after the candidate list was truncated by `--limit`

**File / function.** `src/hlscan/cli.py`, `_cmd_scan`, lines 50–54.

**What is wrong.** `select_candidates()` already applies `ScreenConfig.limit` and
returns only the top-N (`leaderboard.screen`: `return candidates[: config.limit]`).
`_cmd_scan` then filters that *already truncated* list by `--addresses`. An address
that survived screening but ranked below `--limit` is therefore unreachable: the
command reports "no candidate matched the requested addresses" and exits 1. This is
the natural way to re-analyse one specific wallet, and it silently depends on the
default `--limit 10`.

**Evidence.** 12 synthetic leaderboard rows that all pass screening, target address
ranked last:

```
$ /home/da/.venvs/birdeye/bin/python -u /home/da/.cache/hlreview/verify.py    # V6
--- hlscan scan --addresses 0x0000000000000000000000000000000000000000 --limit 3   rc=1
    | fetching leaderboard (cached at .../leaderboard_fake.json)...
    | 3 candidate(s) passed screening
    ! no candidate matched the requested addresses
--- hlscan scan --addresses 0x0000000000000000000000000000000000000000 --limit 50
    | 12 candidate(s) passed screening
    | [1/1] 0x0000000000000000000000000000000000000000
```

Same address, same cache, different `--limit`: found or not found depending on the
ranking, not on the address.

**Fix.** Apply the address filter *before* the limit: parse the leaderboard, filter to
the requested addresses, then screen/limit. `select_candidates` already accepts
`exclude`; add a symmetric `only`/`include` parameter, or have `_cmd_scan` re-run the
screen with `limit=len(requested)` and filter afterwards.

---

### 5. `features.py` — `_grid_spacing_cv` attributes a neighbouring trade's fills to a trade's ladder

**File / function.** `src/hlscan/features.py`, `_grid_spacing_cv`, lines 219–250
(window lookup at line 230 via `_fills_in_window`).

**What is wrong.** The ladder of a trade is reconstructed from *every fill of that coin
whose timestamp falls inside the trade's `[open_time, close_time]` window*, filtered
only by the sign of `fill.delta`. Two problems follow:

1. the window is inclusive on both ends, so the **previous** trade's closing fill —
   which shares the millisecond with this trade's opening fill — lands in the window;
2. the sign filter (`delta > 0` for a long) selects "position-increasing" fills, and a
   `Close Short` fill has `delta = +sz`, so the *previous short's close* is picked up
   as if it were an add-on of this long trade.

The result is a price ladder that starts at the previous trade's exit price.

**Evidence.** A long trade whose real ladder is 100 / 110 / 120, preceded by a short
trade that closes in the same millisecond:

```
$ /home/da/.venvs/birdeye/bin/python -u /home/da/.cache/hlreview/verify.py    # V4
--- long opens in the SAME millisecond as the short's close
    'add' fills used: [('Close Short', 90.0), ('Open Long', 100.0), ('Open Long', 110.0), ('Open Long', 120.0)]
    grid_spacing_cv  = 0.007505563870532501
--- long opens 1 ms after the short's close
    'add' fills used: [('Open Long', 100.0), ('Open Long', 110.0), ('Open Long', 120.0)]
    grid_spacing_cv  = 0.004149377593361073
```

The same wallet, the same trades, an 81 % difference in the feature caused solely by
a foreign fill entering the ladder. `grid_spacing_cv` feeds the `grid_dca` archetype
(`GRID_ARCHETYPE_MAX_CV = 0.15`) and the `grid_spacing` machine signal.

**Fix.** Stop reconstructing trades from time windows. Have `lifecycle.reconstruct`
return, per trade, the list of fills it owns (or the fill `tid`s / an explicit
`add_fill_ids` list), and let `features` use that list. That removes the window
membership problem and the sign-filter problem in one go, and makes the feature
independent of the reconstructor's internal boundaries.

---

### 6. `features.py` / `pipeline.py` — `net_pnl` omits funding *and* the PnL of positions still open at the window edge, and nothing says so

**File / function.** `src/hlscan/features.py` `compute_features` (the `net_pnl`,
`total_pnl`, `funding_pnl`, `funding_share_of_pnl` fields; `funding_share_of_pnl` at
line 419); `src/hlscan/pipeline.py` `analyse_address` (funding pull at line 51,
note assembly at lines 74–90).

**What is wrong.** Two separate amounts are missing from the headline `net_pnl`:

1. **Funding.** `funding` is fetched and stored in `WalletBundle.funding`, and
   `features.funding_pnl` is computed, but funding is added to **nothing**. The CLI's
   `net pnl` column (`cli._cmd_report`) is therefore trading PnL only, while the
   leaderboard PnL the wallets were selected on includes funding.
2. **Open episodes.** `lifecycle.reconstruct` reports only positions that returned to
   flat. PnL booked on partial closes of positions that were still open at the end of
   the window is real, booked PnL that reaches no `Trade` and therefore no feature.

Neither is mentioned in `WalletBundle.notes`, so a reader of the generated report
cannot tell that `net pnl` is a subset of the wallet's realised PnL.

**Evidence.** Live wallet `0xf5d81a135f756ca16544e53c20fc20643ec3ad53`, 2 days of
`userFillsByTime` (22 186 fills, 704 reconstructed trades). The attribution script
walks the same position chain and splits the booked PnL into closed-episode and
still-open-episode buckets; the two buckets re-add to the exchange's total exactly:

```
fills=22186 trades=704
exchange closedPnl over all fills = -204.769156
sum of reconstructed trade.pnl     = -621.643271
unaccounted                        = 416.874115
closed-episode pnl = -621.643271   still-open-episode pnl = 416.874115 (29 episodes still open)
check: closed + open = -204.769156  vs booked -204.769156
```

**416.87 USDC of booked closed PnL — more than the entire closed-trade PnL in absolute
value — never reaches `net_pnl`, `win_rate`, `profit_factor` or `max_drawdown_usd`.**
An earlier run over the same wallet gave a 12.8 % gap. For the long-horizon wallets
this project targets (few, large, long-held positions) the open-episode share is
smaller, but it is never zero.

**Fix.** (a) Add the open-episode PnL and the funding PnL to `FeatureSet` as separate,
clearly named fields (`open_episode_pnl`, `funding_pnl`) and report a
`net_pnl_including_funding` next to the trading-only figure. (b) Add a `WalletBundle`
note whenever open-episode PnL or funding is non-trivial, so the report cannot be read
as the wallet's total PnL. (c) Do not fold funding into `net_pnl` silently — it is a
different economic component and the research report needs it separated.

---

## MINOR

### 7. `features.py` — `_bar_close_ratio`: the 60-minute clause is dead code

**File / function.** `src/hlscan/features.py`, `_bar_close_ratio`, lines 201–215
(clause at line 213).

**What is wrong.** `t % 3_600_000 < 3000` implies `t % 900_000 < 3000` (3 600 000 is a
multiple of 900 000), so the OR-branch never changes the result: the measured quantity
is "share of fills within 3 s after a 15-minute boundary", while the docstring claims
"any multiple of 15 **or** 60 minutes". Harmless numerically, wrong on paper.
Separately, note the baseline: a uniform arrival process lands in a 3 s window with
probability 3/900 = 0.33 %, so `BOT_BAR_CLOSE_NEUTRAL = 0.2` requires a ~60x
enrichment — the constant is a threshold, not a neutral point, and the name says
"neutral".

**Fix.** Drop the 1-hour clause (or make the window the union of both explicitly and
document the baseline), and rename `BOT_BAR_CLOSE_NEUTRAL` to reflect that it is the
*onset* of the signal.

### 8. `classify.py` vs `features.py` — two different definitions of "p90"

**File / function.** `src/hlscan/classify.py` `_percentile` (line 312, nearest-rank)
and `src/hlscan/features.py` `_percentile` (numpy linear interpolation).

**What is wrong.** `features.p90_hold_hours` and the `p90_trade_size` that
`classify._sig_trade_size_tail` computes are both called "p90" but use different
estimators. For small samples (a wallet with 10–20 trades) the two differ materially,
and the human-side `trade_size_tail` ratio is a function of that choice.

**Fix.** Use one implementation (numpy linear) in both modules, or rename them apart.

### 9. `classify.py` — an exact score tie resolves to `human`

**File / function.** `src/hlscan/classify.py` `_decide_label`, line 930
(`return "bot" if bot > human else "human"`).

**What is wrong.** `bot_score == human_score` (and `max >= DECISIVE_SCORE`) returns
`"human"`. A tie is not evidence for either hypothesis; it should be `hybrid` (or a
tie-break that is stated in the rubric).

**Fix.** Treat `bot == human` as `hybrid`.

### 10. `cli.py` — the module docstring names a command that does not exist

**File / function.** `src/hlscan/cli.py` line 4: `hlscreen report`.

**What is wrong.** The console script declared in `pyproject.toml` is `hlscan`. The
docstring is the first thing a reader sees.

**Fix.** `hlscan report`.

### 11. `api.py` — `recent_fills()` returns newest-first and is a latent trap

**File / function.** `src/hlscan/api.py` `HyperliquidAPI.recent_fills`.

**What is wrong.** It returns the API's newest-first order (correctly documented), but
nothing in the package calls it, and `lifecycle.reconstruct` requires ascending
timeline order — feeding `recent_fills()` straight into `reconstruct()` produces a
chain gap on the first coin. The `userFills` ordering rule (`(time, -api_index)`) is
also *not* applied by this method, so it returns rows that `lifecycle` cannot consume.

**Fix.** Delete it, or make it return the same `(time, -api_index)` ordering that
`fills_between` produces.

---

## Checked — no defect found

* **Fill ordering.** Verified against the live API for both endpoints. `userFillsByTime`
  returns rows ascending across the window and **oldest-first inside a millisecond**
  (probe: two same-ms rows with `startPosition` 0.00000006 then 185.89281406 in
  arrival order), so `api.fills_between`'s "arrival index as-is" tie-break is correct;
  `userFills` returns newest-first (probe on `0x7839e2f2…`: arrival-as-is breaks 524
  of 564 chain transitions, reversed arrival breaks 3, `tid` breaks 479), so the
  documented `(time, -api_index)` rule is correct. `tid` is unique per wallet in both
  fixtures (2 000 distinct values in each), so the `seen`-set de-duplication in
  `fills_between` cannot collide.
* **Trade PnL accounting inside closed episodes.** Audited live on
  `0xf5d81a135f756ca16544e53c20fc20643ec3ad53` (22 902 fills / 773 trades): an
  independent walk of the position chain produced the same number of episodes (773),
  and for every matched episode `trade.pnl`, `trade.n_fills` and `trade.fees` agreed
  with the independent computation — **0 mismatches on pnl, 0 on fill counts, 0 on
  fees**. No fill is double-counted and none is dropped inside a closed episode.
* **Direction-flip attribution.** The `Long > Short` fill is charged to the trade it
  closes and is not counted again in the trade it opens; `sum(trade.n_fills)` still
  equals the number of perp fills supplied (3 fills -> 2 + 1). The missing entry price
  in the new trade's excursion path is the trade's own entry price, whose excursion is
  0 by construction, so MFE/MAE are unaffected. No defect.
* **NaN / infinity / crashes on degenerate input.** `compute_features` returns finite
  numbers for empty, single-trade and all-losing input; `profit_factor` uses the
  finite `PROFIT_FACTOR_SENTINEL` (1e9) instead of `inf`; `_percentile`,
  `_coefficient_of_variation`, `_excess_kurtosis` and `_hour_entropy` all guard the
  empty and single-element cases. `classify` on an empty `FeatureSet` returns
  `insufficient_data` without raising. No NaN, no infinity, no exception found.
* **`cli.py` name references.** Every symbol `cli.py` imports (`HyperliquidAPI`,
  `select_candidates`, `analyse_candidates`, `write_bundle`, `ScreenConfig`) exists,
  and both documented commands run: `hlscan scan --list-only` prints the screened
  candidates, `hlscan report` renders the markdown table and the per-address sections
  from the saved bundles (`hlscan report --out data/processed` -> 1.4 s, correct
  table). The only CLI defect found is finding 4.

---

## Fixed since the reviewed snapshot

* **`features.compute_features` — `active_days` was derived from trade openings only.**
  At the reviewed snapshot this made `active_days = 0` and
  `fills_per_active_day = 0.0` for a wallet with 2 000 fills and 0 reconstructed
  round trips (the `fills_bobbybigsize` fixture), i.e. the highest-weighted machine
  signal (`fills_per_active_day`, weight 14/104) reported zero for a very busy wallet;
  with 10 synthetic trades spread over 10 days the same wallet reported 200
  fills/day against a truth of 2 000. The current tree computes `active_days` from the
  fill days (falling back to trade-open days), and the same fixture now reports
  `active_days = 1`, `fills_per_active_day = 2000.0`. Verified fixed at
  `51c8ec4`. Reported here for the record only.

---

## Summary

The pipeline's trade reconstruction itself is sound — the position chain, the episode
boundaries and the PnL accounting agree with an independent walk of the live data on
22 902 fills / 773 trades, with zero mismatches — and the fill-ordering rules are
right for both API endpoints. What is not trustworthy is everything *downstream* of
the reconstruction. The clearest single defect is that `HyperliquidAPI.funding` never
checks the API's 500-row cap, so for a wallet holding 39 coins the seven-day funding
call returns 500 of 3 500 rows (14 %), and over the pipeline's 90-day default roughly
45 000 funding rows collapse to 6 500: `funding_pnl`, `funding_share_of_pnl` and the
`funding_carry` archetype are therefore wrong for exactly the long-horizon,
multi-coin, carry-heavy wallets this project exists to find. Alongside that, the
classifier turns *absent* data into evidence — a wallet with 2 000 fills and zero
closed round trips is published as "hybrid / market_maker" at 64 % confidence on the
strength of `median_hold_hours=0`, `size_cv=0` and `hour_entropy=0` — and every
reason string it prints quotes the far end of its own ramp, so lines such as
"size_cv=0.16 vs <=0.15 — a scripted book sizes repeatedly and identically [evidence
97%]" assert comparisons the numbers contradict. Consequently the headline **win
rate, net PnL, drawdown and bot/human verdict cannot currently be trusted**: the win
rate and drawdown are computed over closed round trips only (with 8–13 % of the
exchange's booked PnL belonging to positions still open at the window edge and no
note saying so), the net PnL excludes funding entirely, and the verdict is produced
from signals that fire on missing data as readily as on measured behaviour. The
leaderboard screen itself is sound (211 of 47 846 real rows survive the default
configuration) and the CLI flow works apart from `--addresses` being applied after
`--limit`; the fix list is: page `userFunding` properly, make "no data" unmeasurable
in the classifier, print the threshold each reason actually crossed, attribute ladder
fills by trade rather than by time window, and report open-episode and funding PnL
separately from trading PnL.
