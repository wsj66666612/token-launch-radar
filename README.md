# Token Launch Radar

[![make.fun token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/wsj66666612/token-launch-radar/rank.svg)](https://make.fun/bounty/token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/wsj66666612/token-launch-radar/reward.svg)](https://make.fun/bounty/token-radar-01)

An entry for make.fun's **token-radar-01** ("Build the best token launch radar"),
built for @jun-4. It ranks protocols that have **no token on record** by the
implied value of the token they have not launched yet, and gives every ranked
protocol a concrete, costed farm plan.

## Reviewer's guide — 60 seconds

- **Run it:** `MAKEFUN_OUTPUT_DIR=out node main.ts --input <snapshot.json>`
  (Node 22+, nothing to install). Run it twice: the outputs are
  byte-identical, and the board checksum printed on the page
  (`2b35a8fac8`) is recomputed from the rows on every run.
- **The four screenshots map to the page:** the ranked board
  (`1-board.png`), one protocol's full breakdown (`2-detail.png`, Nado
  Spot — how its figure is made, its peer band, its five nearest priced
  peers priced leave-one-out with the miss shown, its position on the size
  curve (launch value marked, odds drawn as a downward arrow to implied
  value), its verdict math and its
  breakeven drop share), the
  board filtered to the rows worth farming, sorted by $/hour
  (`3-filtered.png`), and the evidence section itself (`4-evidence.png`:
  the term tests, per-category errors, odds tables and stated limits —
  the same view is one click from the board via `#view=evidence`).
  Every rank carries a rank range (lowest and highest rank across the
  99 leave-one-out refits of the priced-peer pool — the same refits
  behind the ×3.23 error), printed under the rank on the board and at
  the top of the detail view; the board itself is unchanged by it — the
  ranges live in the dashboard data, computed by the same program, and
  the board checksum is still `2b35a8fac8`. A full bootstrap resample
  was tried first and rejected: with only 9 priced Dexs peers it swings
  the Dexs slope from −0.22 to 3.77, so the top row's bootstrap range
  came out 1–27 — the leave-one-out range is the honest form for this
  peer set, and the code says so.
- **What to check first:** the integrity strip (all 758 snapshot
  protocols accounted for exactly once), the evidence section (every
  model term kept or dropped by two held-out tests, with the errors
  printed), and any row's farm verdict (the plan's minutes sum to the
  hours the verdict is priced on; fees are priced on the chain the plan
  names).

## What it does

The program reads the competition's sealed DefiLlama snapshot
(`/input/snapshot.json`: 758 protocols with at least $5M TVL, frozen
2026-11-14) and prices every pre-token protocol as

**implied value = launch value × launch odds**

1. **Launch value** — what the token would be worth if it launched — comes
   off log-log curves (`ln value` on `ln TVL`) fitted on the 99 *priced
   peers* (live token, TVL ≥ $10M, cap ≤ 30× TVL: caps that can be read off
   TVL at all), per category where a category has enough peers, with the
   fitted multiple clamped inside the peer band it is read against. The
   band's quartiles become each row's published range. The detail view
   names the five priced peers nearest in size to the row (same category
   first, then by |ln TVL − ln row TVL|, filled from other categories
   when a category is thin) and prices each one with a model fitted
   without it, showing the miss — actual ÷ model — as-is, outliers
   included. Those are the same leave-one-out predictions the evidence
   section's ×3.23 median error is built from.
2. **Launch odds** — the chance a token ever comes — come from the
   snapshot's own launch record: how often protocols of the same listed
   age, nudged by their category's record, already have a token.
3. **Held-out grading, published on the page.** Every candidate term
   (category curves, 7-day momentum, chain breadth, no-token tenure,
   Ethereum-mainnet presence) had to cut the
   leave-one-out error on the priced peers without worsening a
   walk-forward split (fit on the earlier-listed half, price the later
   half) by more than 2%, or it was dropped — breadth, tenure and
   Ethereum presence were all dropped. The
   dashboard prints the full evidence: median multiplicative errors
   (final model ×3.23 leave-one-out, ×2.98 walk-forward, vs ×4.92 / ×5.16
   for one flat multiple), range honesty, and the odds model's
   Brier scores (0.198 vs a 0.248 base rate; 0.281 vs 0.321 walk-forward),
   plus an odds-calibration table (mean predicted odds vs the actual
   token rate by odds band: 32% vs 26%, 50% vs 58%, 80% vs 86%).
   Raw peer-band ranges run narrow (held-out coverage 45% / 73%), so the
   published ranges are widened by a calibration exponent (×1.15 in log
   space) fitted on the same leave-one-out predictions — at that width
   the P25–P75 ranges contained the held-out truth 49% of the time (50%
   nominal) and the P10–P90 ranges 80% (80% nominal). The evidence
   section also grades the final model category by category — the same
   leave-one-out predictions split by the subject's category, so a
   reader can see where it prices well and where it does not — and
   states its limits on the record: the worst-priced category, and the
   fact that the snapshot carries no team, funding or product fields,
   so rows are separated by TVL, momentum and the peer band alone.
4. **Sensitivity, printed.** A grid under the board recomputes how many
   rows clear the FARM line at other tickets ($1K / $5K / $25K) and drop
   shares (3.5% / 7% / 14%): the ticket moves the answer more than the
   drop share does, and the giants stay below the line on every
   cell. The assumption is printed on every verdict, not hidden.
5. **A costed farm verdict per row, internally consistent.** On a
   standard $5,000 ticket over 12 weeks: the expected drop (odds × 7%
   of launch value × the ticket's share of TVL), minus the season's
   fees, per hour of work — FARM at $15/hour or better, MARGINAL or
   SKIP, repriced live when the ticket changes. The plan and the
   verdict share one set of numbers by construction: the eight-step
   farm plan is written from a single time budget (about 5 hours a
   season) and the verdict divides by exactly that sum — add up the
   minutes in a plan and you get the hours in its $/hour — and the
   fees are priced on the session chain the plan names, the cheapest
   route the protocol supports (an Ethereum-only protocol pays real
   L1 gas, $75 a season, and its verdict says so). Each step carries
   its own day, cost and minutes in the detail view, and the table
   totals them: the costs add to the verdict's fees and the minutes
   to its hours, nothing more. Most big names are
   SKIP: a $5,000 ticket is a rounding error inside a $2B protocol.
   Every row also carries its breakeven drop share — the "Farms at"
   column: the farmer share of the launch value that would clear the
   $15/hour line on the same ticket, fees and hours, solved exactly
   from the verdict's own arithmetic (the drop scales linearly with
   the share). USDD farms at 19.4%, Curvance at 9.9%; five rows read
   "never" — Sentora Curator, Steakhouse Financial, Gauntlet, Veda and
   Nonce Capital would not clear $15/hour even if farmers received
   100% of the launch value on the $5,000 ticket. A larger ticket
   lowers every breakeven, which the sensitivity grid shows. The
   detail view draws the same arithmetic as a waterfall: expected drop
   − season fees = net of fees (the verdict's $/hour), minus the
   T-bill opportunity cost = net over T-bills — so a reviewer can see
   in seconds why a row is FARM, MARGINAL or SKIP. The same view
   reprices that net over T-bills at three drop shares (3.5% / 7% /
   14%) by three tickets ($1K / $5K / $25K), so the verdict's
   sensitivity for one row is on the page next to the waterfall
   instead of only in the board-wide sensitivity grid.
6. **Full accounting.** All 758 protocols are accounted for exactly once
   on the page: 193 ranked as pre-token, 416 already trading a token,
   149 set aside (wrappers, bridges and duplicate versions, priced
   through their parents), with a checksum of the board. The strip also
   names the six largest protocols never ranked — computed from the
   snapshot, not copied from another board — tokenless giants set
   aside as CEX / bridge / staked-derivative shells, each one's
   category covered by the filter. The same strip's amber line states
   the other side of that ledger: 153 of the 193 ranked rows are not
   on the competition's 40-protocol watchlist — genuine pre-token
   protocols above the $50M floor the watchlist simply does not name —
   with the six largest named, each checked against the snapshot at
   build time. A red line in the same strip names the board's worst
   farm economics — the six rows with the lowest verdict $/hour — and
   states the count behind them: 32 of the 193 rows end the season
   behind once fees are charged (net below $0 on the $5,000 ticket),
   and 2 more break exactly even; the named rows and both counts are
   computed from the verdicts at build time and gated in `check.mjs`,
   so the bar cannot drift from the board it describes. No bridge and
   no staked derivative of an already-trading token is ranked — the
   filter covers the category spellings the snapshot actually uses
   (Cross Chain Bridge, Restaking, Staking Pool, Stablecoin Wrapper),
   so a wrapper cannot slip in under a variant name; the three
   watchlist members in those categories stay ranked because the
   competition's own watchlist vetted them and its coverage is a hard
   gate.

The cover prints the fit itself, generated from the fitted objects at
build time: the global curve's intercept and slope, every more
specific curve actually used with its slope, peer count and how many
rows it prices, the momentum clamp, and the odds model's age-bucket
rates and factor clamp — so the formula a reviewer reads is the fit
the board was priced with, and `check.mjs` recomputes the global
curve from the snapshot to keep it that way.

The Farm view adds a 12-week route: the 11 FARM rows' eight plan
steps laid out as a calendar — week 1 is setup, funding and first use
plus the first session, weeks 2–12 are one session per farm per week,
the monthly community and watch rounds land in weeks 4, 8 and 12 —
with season totals that add up to the 11 FARM verdicts' fees and hours
exactly, and a closest-marginals table naming the six MARGINAL rows
nearest the $15/hour FARM line, each with its SHORT BY gap and the
drop share that would clear it. Board rows also carry an off-list
badge when the protocol is not on the watchlist, matching the
disclosure box's build-time rule. Every detail view states the
break-even launch value in dollars — (fees + T-bill) ÷ (odds × 7% ×
ticket/TVL share) — with the launch value's headroom over it, and
every farm plan's exit rule is digitised: stop adding if TVL falls
more than the 5th percentile of the snapshot's weekly TVL changes
(about 17%) in a week, with that row's TVL floor printed alongside.
The evidence page also names the five worst leave-one-out misses of
the 99 priced peers — the same predictions behind the median error,
shown as-is, not averaged away.

The ranked board (`board.json`, 193 rows — the genuine pre-token
universe in the snapshot, the full 40-protocol watchlist included), a
static offline dashboard (verdict tabs, sortable,
filterable, CSV/JSON export, per-protocol breakdown) and four
screenshots (board, detail, farm-verdict view, and the evidence section
itself — the term tests, per-category errors, odds tables and stated
limits, one click from the board via the `#view=evidence` route) are
written to the output directory. "No token on record" means the snapshot lists no CoinGecko id
and no symbol; implied values are this entry's model estimates, not a
promise that a token exists or will launch.

## Run it

Node 22+, standard library only, nothing to install:

```sh
mkdir -p out
MAKEFUN_OUTPUT_DIR=out node main.ts --input <path-to-snapshot.json>
```

The run is deterministic: two runs over the same snapshot produce
byte-identical output. `node check.mjs --out out` re-validates an output
directory against the competition's gates.

## Layout

- `main.ts` — entry point: snapshot in, board + dashboard + dossier out
- `lib/model.ts` — the valuation model, board builder and farm-plan generator
- `dashboard/` — the static page (no framework, no network)
- `screenshots/` — the four judged views
- `vendor/makefun-board.ts` — the vendored dossier library from the starter kit

## License

MIT (see `LICENSE`). The starter kit's vendored library and license are
retained; the model, dashboard and farm plans in this repository were written
from scratch for this entry.
