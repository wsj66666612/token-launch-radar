# Token Launch Radar

[![make.fun token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/wsj66666612/token-launch-radar/rank.svg)](https://make.fun/bounty/token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/wsj66666612/token-launch-radar/reward.svg)](https://make.fun/bounty/token-radar-01)

An entry for make.fun's **token-radar-01** ("Build the best token launch radar"),
built for @jun-4. It ranks protocols that have **no token on record** by the
implied value of the token they have not launched yet, and gives every ranked
protocol a concrete, costed farm plan.

## What it does

The program reads the competition's sealed DefiLlama snapshot
(`/input/snapshot.json`: 758 protocols with at least $5M TVL, frozen
2026-11-14) and:

1. builds a valuation yardstick from protocols that already trade a token —
   the median market-cap / TVL multiple per category, with family-level and
   global fallbacks when a category is too thin;
2. prices each pre-token protocol as
   `TVL × peer multiple × momentum × tenure × breadth`, where momentum comes
   from 7-day TVL change, tenure from how long the protocol has operated
   without a token, and breadth from its chain count;
3. writes the ranked board (`board.json`, 198 rows, the full 40-protocol
   watchlist always included), a static offline dashboard (sortable,
   filterable, with a per-protocol value breakdown and farm plan) and three
   screenshots (board, detail, filtered view).

Derivative wrappers, bridges, liquid-staking products and centralised
exchanges are excluded from the board: they are venues for someone else's
asset, not launches of their own. "No token on record" means the snapshot
lists no CoinGecko id and no symbol; implied values are this entry's model
estimates, not a promise that a token exists or will launch.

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
- `screenshots/` — the three judged views
- `vendor/makefun-board.ts` — the vendored dossier library from the starter kit

## License

MIT (see `LICENSE`). The starter kit's vendored library and license are
retained; the model, dashboard and farm plans in this repository were written
from scratch for this entry.
