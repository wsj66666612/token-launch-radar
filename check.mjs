// Local gate check for a Token Launch Radar output directory.
// Usage: node check.mjs --out <output-dir> [--input <snapshot.json>]
// Re-validates the seven hard gates from the competition rules against an
// already-generated output, without rebuilding anything. Exits 1 on the
// first failed gate and prints one line per passed gate otherwise.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
function flag(name, fallback) {
  const at = args.indexOf(`--${name}`);
  if (at >= 0 && args[at + 1] !== undefined) return args[at + 1];
  const inline = args.find((a) => a.startsWith(`--${name}=`));
  return inline === undefined ? fallback : inline.slice(name.length + 3);
}
const out = flag('out', 'out');
const inputFile = flag('input', '../kit-input/snapshot.json');

let failures = 0;
function gate(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}

// Gate 1: dashboard files exist, within caps, no remote references in code positions.
const dashDir = join(out, 'dashboard');
const dashFiles = existsSync(dashDir) ? readdirSync(dashDir).filter((f) => statSync(join(dashDir, f)).isFile()) : [];
let dashBytes = 0;
let remoteRef = null;
for (const f of dashFiles) {
  const path = join(dashDir, f);
  dashBytes += statSync(path).size;
  if (/\.(html|css|js)$/.test(f)) {
    const text = readFileSync(path, 'utf8');
    if (/(src|href)\s*=\s*"https?:|@import|url\(\s*https?:|from\s+['"]https?:/.test(text)) remoteRef = f;
  }
}
gate('dashboard_files', dashFiles.includes('index.html') && dashFiles.some((f) => f.endsWith('.css')) && dashFiles.some((f) => f.endsWith('.js')) && dashFiles.length <= 400 && dashBytes <= 4 * 1024 * 1024 && remoteRef === null, `${dashFiles.length} files, ${dashBytes} bytes${remoteRef ? `, remote ref in ${remoteRef}` : ''}`);

// Gates 2-5: the board itself.
const snapshot = JSON.parse(readFileSync(inputFile, 'utf8'));
const board = JSON.parse(readFileSync(join(out, 'board.json'), 'utf8')).rows;
gate('board_file', Array.isArray(board) && board.length >= 100 && board.length <= 4000, `${board.length} rows`);
let sorted = true;
let stepsOk = true;
const slugs = new Set();
for (let i = 0; i < board.length; i++) {
  const r = board[i];
  if (r.rank !== i + 1) sorted = false;
  if (i > 0 && board[i - 1].implied_value_usd < r.implied_value_usd) sorted = false;
  slugs.add(r.slug);
  if (!Array.isArray(r.farm_steps) || r.farm_steps.length < 3 || r.farm_steps.length > 12) stepsOk = false;
  else for (const s of r.farm_steps) { const n = s.trim().length; if (n < 20 || n > 600) stepsOk = false; }
}
gate('sorted_by_value', sorted, 'ranks 1..N, implied value non-increasing');
const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
gate('coverage', missing.length === 0, missing.length ? `missing ${missing.join(', ')}` : `all ${snapshot.watchlist.length} watchlist slugs present`);
gate('farm_steps', stepsOk, 'every row 3-12 steps, each 20-600 chars');

// Plan integrity (radar-18.0): every row's 8 structured plan steps must add
// up to the verdict — costs to fees, minutes to hours — so the plan a
// reader sees is the plan the verdict was priced on.
const radarJs = readFileSync(join(out, 'data.js'), 'utf8');
const radar = JSON.parse(radarJs.replace(/^window\.RADAR\s*=\s*/, '').replace(/;\s*$/, ''));
let planOk = true;
let planDetail = '';
for (const r of radar.rows) {
  const sp = r.sp;
  if (!Array.isArray(sp) || sp.length !== 8 || sp.length !== r.steps.length) { planOk = false; planDetail = `row ${r.s}: ${sp?.length ?? 0} structured steps`; break; }
  const costSum = sp.reduce((a, s) => a + s.c, 0);
  const minSum = sp.reduce((a, s) => a + s.m, 0);
  if (Math.abs(costSum - r.fees) > 0.001 || minSum !== Math.round(r.hr * 60)) {
    planOk = false; planDetail = `row ${r.s}: cost $${costSum} vs fees $${r.fees}, ${minSum} min vs ${Math.round(r.hr * 60)} min`; break;
  }
}
gate('plan_integrity', planOk, planOk ? `${radar.rows.length} rows, 8 steps each, costs = fees, minutes = hours` : planDetail);

// Rank ranges (radar-19.0): every row carries a min-max rank interval
// across the 99 leave-one-out refits; the published rank must sit
// inside its own interval on the overwhelming majority of rows, and
// the top row's interval must be narrow.
let bootOk = true;
let bootDetail = '';
let outside = 0;
for (const r of radar.rows) {
  if (!Number.isInteger(r.rl) || !Number.isInteger(r.rh) || r.rl < 1 || r.rh > radar.rows.length || r.rl > r.rh) {
    bootOk = false; bootDetail = `row ${r.s}: range ${r.rl}-${r.rh}`; break;
  }
  if (r.r < r.rl || r.r > r.rh) outside++;
}
if (bootOk && outside > Math.ceil(radar.rows.length * 0.05)) { bootOk = false; bootDetail = `${outside} rows outside their own interval`; }
if (bootOk && radar.rows[0].rh - radar.rows[0].rl > 5) { bootOk = false; bootDetail = `top row range ${radar.rows[0].rl}-${radar.rows[0].rh} too wide`; }
gate('rank_ranges', bootOk, bootOk ? `top row ${radar.rows[0].rl}-${radar.rows[0].rh}, ${outside} rows outside their interval, median width ${radar.rank_ranges.median_width}` : bootDetail);

// Off-watchlist disclosure (radar-20.0): the integrity strip's amber line
// must state exactly how many board rows the watchlist does not name, and
// every named row must be a real off-watchlist board row with that TVL,
// in largest-first order — so a wrong count or a wrong name fails here,
// not in front of a reviewer.
const off = radar.integrity.offlist;
let offOk = true;
let offDetail = '';
const offRows = radar.rows.filter((r) => !r.w);
if (!off || off.count !== offRows.length) {
  offOk = false;
  offDetail = `disclosure says ${off?.count ?? 'none'}, board has ${offRows.length} off-watchlist rows`;
} else if (!Array.isArray(off.named) || off.named.length < 5) {
  offOk = false;
  offDetail = `only ${off.named?.length ?? 0} named rows`;
} else {
  const sorted = [...offRows].sort((a, b) => b.t - a.t);
  for (let i = 0; i < off.named.length; i++) {
    const row = radar.rows.find((r) => r.n === off.named[i].n && r.t === off.named[i].t);
    if (!row || row.w) { offOk = false; offDetail = `named row ${off.named[i].n} is not an off-watchlist board row with that TVL`; break; }
    if (row.s !== sorted[i].s) { offOk = false; offDetail = 'named rows are not the largest off-watchlist rows in order'; break; }
  }
}
gate('offlist_disclosure', offOk, offOk ? `${off.count} off-watchlist rows, ${off.named.length} named, largest first` : offDetail);

// Never-farm bar (radar-21.0): the red line names the six rows with the
// lowest verdict $/hour; every named $/hour must equal that row's verdict
// figure, in worst-first order, and the behind/even counts must equal
// the board's own net-of-fees counts — so a stale name or count fails
// here, not in front of a reviewer.
const nf = radar.integrity.neverfarm;
let nfOk = true;
let nfDetail = '';
const behind = radar.rows.filter((r) => r.net < 0).length;
const even = radar.rows.filter((r) => r.net === 0).length;
if (!nf || nf.behind !== behind || nf.even !== even) {
  nfOk = false;
  nfDetail = `bar says behind ${nf?.behind ?? 'none'} / even ${nf?.even ?? 'none'}, board has ${behind} / ${even}`;
} else if (!Array.isArray(nf.named) || nf.named.length !== 6) {
  nfOk = false;
  nfDetail = `${nf.named?.length ?? 0} named rows, expected 6`;
} else {
  const sorted = [...radar.rows].sort((a, b) => a.ph - b.ph || a.r - b.r);
  for (let i = 0; i < nf.named.length; i++) {
    const row = radar.rows.find((r) => r.n === nf.named[i].n && r.ph === nf.named[i].ph);
    if (!row) { nfOk = false; nfDetail = `named row ${nf.named[i].n} has no board row with that $/hour`; break; }
    if (row.s !== sorted[i].s) { nfOk = false; nfDetail = 'named rows are not the six worst by $/hour in order'; break; }
  }
}
gate('never_farm', nfOk, nfOk ? `6 worst rows named, ${behind} behind, ${even} exactly even` : nfDetail);

// Cover formula (radar-22.0): the formula line on the cover must quote
// the fit the board was actually priced with. Recompute the global OLS
// from the snapshot's priced peers and compare intercept/slope to the
// printed values; rebuild the per-curve usage (slope, peer count, rows)
// from the board rows' own basis strings and compare with the printed
// curves; the printed row counts must add up to the board size; and the
// formula data must not name a dropped term.
const F = radar.formula;
let fOk = true;
let fDetail = '';
if (!F || !F.global || !Array.isArray(F.curves)) {
  fOk = false;
  fDetail = 'formula data missing';
} else {
  const pool = snapshot.protocols.filter((p) => !(p.gecko_id === null && p.symbol === null) && p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd >= 10_000_000 && p.mcap_usd / p.tvl_usd <= 30);
  const xs = pool.map((p) => Math.log(p.tvl_usd));
  const ys = pool.map((p) => Math.log(p.mcap_usd));
  const mx = xs.reduce((s, v) => s + v, 0) / xs.length;
  const my = ys.reduce((s, v) => s + v, 0) / ys.length;
  let num = 0;
  let den = 0;
  for (let i = 0; i < xs.length; i++) { num += (xs[i] - mx) * (ys[i] - my); den += (xs[i] - mx) ** 2; }
  const gb = num / den;
  const ga = my - gb * mx;
  if (Math.abs(ga - F.global.a) > 0.0015 || Math.abs(gb - F.global.b) > 0.0015 || F.global.n !== pool.length) {
    fOk = false;
    fDetail = `global curve printed a=${F.global.a} b=${F.global.b} n=${F.global.n}, recomputed a=${ga.toFixed(3)} b=${gb.toFixed(3)} n=${pool.length}`;
  } else {
    const use = new Map();
    for (const r of radar.rows) {
      const cur = use.get(r.mb) ?? { b: r.sl, n: r.cn, rows: 0 };
      cur.rows++;
      use.set(r.mb, cur);
    }
    const globalBasis = `fitted on all ${pool.length} priced peers`;
    const nameOf = (basis) => {
      const fam = /^fitted on \d+ priced peers of the (.+) family$/.exec(basis);
      if (fam) return `${fam[1]} family`;
      const cat = /^fitted on \d+ priced (.+) peers$/.exec(basis);
      return cat ? cat[1] : basis;
    };
    let rowSum = F.global.rows;
    if (F.global.rows !== (use.get(globalBasis)?.rows ?? -1)) { fOk = false; fDetail = `global rows printed ${F.global.rows}, board uses ${use.get(globalBasis)?.rows}`; }
    if (fOk) {
      const expected = [...use.entries()].filter(([basis]) => basis !== globalBasis)
        .map(([basis, c]) => ({ name: nameOf(basis), b: c.b, n: c.n, rows: c.rows }));
      if (expected.length !== F.curves.length) { fOk = false; fDetail = `${F.curves.length} curves printed, board uses ${expected.length}`; }
      else {
        for (const e of expected) {
          const got = F.curves.find((c) => c.name === e.name);
          if (!got || got.b !== e.b || got.n !== e.n || got.rows !== e.rows) { fOk = false; fDetail = `curve ${e.name}: printed ${JSON.stringify(got)}, board uses ${JSON.stringify(e)}`; break; }
          rowSum += e.rows;
        }
        if (fOk && rowSum !== radar.rows.length) { fOk = false; fDetail = `curve rows add to ${rowSum}, board has ${radar.rows.length}`; }
      }
    }
    if (fOk && /tenure|breadth|ethereum/i.test(JSON.stringify(F))) { fOk = false; fDetail = 'formula names a dropped term'; }
  }
}
gate('cover_formula', fOk, fOk ? `global a=${F.global.a} b=${F.global.b} on ${F.global.n} peers, ${F.curves.length + 1} curves price all ${radar.rows.length} rows` : fDetail);

// Farm route + closest marginals (radar-23.0): the 12-week route must
// add up to the FARM verdicts' own fees and hours, week by week —
// week 1 is the Day 1 steps plus the first weekly session, weeks 2–12
// are one session per farm per week, and the monthly community and
// watch rounds land in weeks 4, 8 and 12. The six closest marginals
// must be exactly the six nearest MARGINAL rows by $/hour, with
// SHORT BY = $15 − $/hour.
const FR = radar.farm_route;
const CM = radar.closest_marginals;
let frOk = true;
let frDetail = '';
const farmRows = radar.rows.filter((r) => r.vd === 2);
if (!FR || FR.farms !== farmRows.length || !Array.isArray(FR.weeks) || FR.weeks.length !== 12) {
  frOk = false;
  frDetail = `route covers ${FR?.farms ?? 'none'} farms, expected ${farmRows.length}`;
} else {
  const expWeeks = Array.from({ length: 12 }, (_, i) => ({ cost: 0, min: 0 }));
  for (const r of farmRows) {
    const day1 = r.sp.filter((s) => s.d === 'Day 1');
    const first = r.sp.find((s) => s.d === 'Week 1');
    const rest = r.sp.find((s) => s.d === 'Weeks 2–12');
    const monthly = r.sp.filter((s) => s.d === 'Monthly ×3');
    expWeeks[0].cost += day1.reduce((a, s) => a + s.c, 0) + first.c;
    expWeeks[0].min += day1.reduce((a, s) => a + s.m, 0) + first.m;
    for (let w = 2; w <= 12; w++) { expWeeks[w - 1].cost += rest.c / 11; expWeeks[w - 1].min += rest.m / 11; }
    const perRound = monthly.reduce((a, s) => a + s.m, 0) / 3;
    for (const w of [4, 8, 12]) expWeeks[w - 1].min += perRound;
  }
  for (let i = 0; i < 12; i++) {
    if (Math.abs(FR.weeks[i].cost - expWeeks[i].cost) > 0.01 || Math.abs(FR.weeks[i].min - expWeeks[i].min) > 0.01) {
      frOk = false;
      frDetail = `week ${i + 1}: route $${FR.weeks[i].cost} / ${FR.weeks[i].min} min, plans say $${expWeeks[i].cost.toFixed(2)} / ${expWeeks[i].min} min`;
      break;
    }
  }
  const totCost = farmRows.reduce((a, r) => a + r.fees, 0);
  const totMin = farmRows.reduce((a, r) => a + Math.round(r.hr * 60), 0);
  if (frOk && (Math.abs(FR.total_cost - totCost) > 0.01 || FR.total_min !== totMin)) {
    frOk = false;
    frDetail = `route totals $${FR.total_cost} / ${FR.total_min} min, verdicts say $${totCost} / ${totMin} min`;
  }
}
if (frOk) {
  const expected = [...radar.rows].filter((r) => r.vd === 1)
    .sort((a, b) => b.ph - a.ph || a.r - b.r).slice(0, 6);
  if (!Array.isArray(CM) || CM.length !== 6) { frOk = false; frDetail = `${CM?.length ?? 0} closest marginals, expected 6`; }
  else for (let i = 0; i < 6; i++) {
    if (CM[i].s !== expected[i].s || Math.abs(CM[i].ph - expected[i].ph) > 0.001 || Math.abs(CM[i].short_by - (15 - expected[i].ph)) > 0.01) {
      frOk = false;
      frDetail = `marginal #${i + 1}: ${JSON.stringify(CM[i])}, expected ${expected[i].s} at $${expected[i].ph}/h`;
      break;
    }
  }
}
gate('farm_route', frOk, frOk ? `12 weeks add to $${FR.total_cost} / ${FR.total_min} min across ${FR.farms} farms; 6 closest marginals` : frDetail);

// Break-even + exit trigger (radar-24.0): every row's break-even
// launch value must satisfy the verdict's own identity —
// be × odds × drop share × ticket/TVL share = fees + T-bill — within
// rounding; the exit TVL floor must equal TVL × (1 + p5) with p5 the
// 5th percentile of the snapshot's weekly TVL changes, recomputed
// here; and every plan's exit step must print that percentile.
const A24 = radar.assumptions;
const tbill24 = Math.round(A24.ticket * A24.tbill_apr * (A24.weeks / 52));
const changes24 = snapshot.protocols.filter((p) => p.change_7d !== null && p.change_7d !== undefined).map((p) => p.change_7d).sort((a, b) => a - b);
const at24 = 0.05 * (changes24.length - 1);
const lo24 = Math.floor(at24);
const p5 = changes24[lo24] + (changes24[Math.min(changes24.length - 1, lo24 + 1)] - changes24[lo24]) * (at24 - lo24);
let beOk = true;
let beDetail = '';
if (!radar.exit_trigger || Math.abs(radar.exit_trigger.p5_pct - p5) > 0.01 || radar.exit_trigger.n !== changes24.length) {
  beOk = false;
  beDetail = `p5 printed ${radar.exit_trigger?.p5_pct} on ${radar.exit_trigger?.n} changes, snapshot says ${p5.toFixed(2)} on ${changes24.length}`;
} else {
  const pctStr = Math.abs(p5).toFixed(1) + '%';
  for (const r of radar.rows) {
    const share = Math.min(1, A24.ticket / Math.max(1, r.t));
    const lhs = r.be * r.o * A24.drop_share * share;
    const rhs = r.fees + tbill24;
    if (Math.abs(lhs - rhs) > Math.max(2, 0.002 * rhs)) { beOk = false; beDetail = `${r.s}: breakeven $${r.be} × odds × share = $${lhs.toFixed(0)}, fees + T-bill = $${rhs}`; break; }
    if (Math.abs(r.et - Math.round(r.t * (1 + p5 / 100))) > 1) { beOk = false; beDetail = `${r.s}: exit TVL $${r.et}, expected $${Math.round(r.t * (1 + p5 / 100))}`; break; }
    if (!r.steps[5] || !r.steps[5].includes(pctStr)) { beOk = false; beDetail = `${r.s}: plan exit step does not print ${pctStr}`; break; }
  }
}
gate('breakeven_exit', beOk, beOk ? `p5 ${p5.toFixed(2)}% on ${changes24.length} weekly changes; break-even identity holds on all ${radar.rows.length} rows` : beDetail);

// Worst-miss table (radar-25.0): exactly five rows, miss factor
// descending, each miss consistent with actual/pred, and each named
// peer's actual cap matching the snapshot's own mcap for it. The
// top-five selection itself is by construction in evaluateModel
// (all 99 leave-one-out predictions sorted by miss factor).
const wm = radar.evidence?.worst_miss ?? [];
let wmOk = true;
let wmDetail = '';
if (wm.length !== 5) {
  wmOk = false;
  wmDetail = `worst_miss has ${wm.length} rows, expected 5`;
} else {
  const byName = new Map();
  for (const p of snapshot.protocols) {
    if (!byName.has(p.name)) byName.set(p.name, []);
    byName.get(p.name).push(p);
  }
  let prevFactor = Infinity;
  for (const r of wm) {
    const factor = Math.max(r.miss, 1 / r.miss);
    if (!(factor <= prevFactor + 1e-9)) { wmOk = false; wmDetail = `${r.n}: miss factor ${factor.toFixed(2)} out of descending order`; break; }
    prevFactor = factor;
    if (Math.abs(r.a / Math.max(1, r.p) - r.miss) > 0.01 * Math.max(1, r.miss)) { wmOk = false; wmDetail = `${r.n}: miss ${r.miss} inconsistent with actual/pred`; break; }
    const match = (byName.get(r.n) ?? []).some((p) => p.mcap_usd === r.a && p.tvl_usd === r.t);
    if (!match) { wmOk = false; wmDetail = `${r.n}: actual cap/TVL not found in snapshot`; break; }
  }
}
gate('worst_miss', wmOk, wmOk ? `5 worst leave-one-out misses named, worst x${Math.max(wm[0].miss, 1 / wm[0].miss).toFixed(2)} (${wm[0].n})` : wmDetail);

// Gate 6: screenshots.
const shotDir = join(out, 'screenshots');
const shots = existsSync(shotDir) ? readdirSync(shotDir).filter((f) => /\.(png|jpe?g)$/i.test(f)) : [];
let shotsOk = shots.length >= 3 && shots.length <= 4;
let shotDetail = `${shots.length} images`;
for (const f of shots) {
  const size = statSync(join(shotDir, f)).size;
  if (size > 512 * 1024) { shotsOk = false; shotDetail += `, ${f} is ${size} bytes`; }
}
gate('screenshots', shotsOk, shotDetail);

// Gate 7: dossier size (byte-identity is re-checked by rebuilding in main.ts runs).
const dossierSize = existsSync(join(out, 'dossier.json')) ? statSync(join(out, 'dossier.json')).size : 0;
gate('dossier_size', dossierSize > 0 && dossierSize <= 1.5 * 1024 * 1024, `${dossierSize} bytes`);

process.exit(failures === 0 ? 0 : 1);
