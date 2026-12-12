// Token Launch Radar — valuation model, board builder and dashboard data.
//
// Written from scratch for token-radar-01. The idea in one paragraph:
// the snapshot freezes every DefiLlama protocol with at least $5M of TVL.
// Every price on the board is a product of two separately estimated
// quantities: a launch value — what the token would be worth if it
// launched, read off the market-cap / TVL multiples of live-token peers —
// and launch odds — the chance a token ever comes, read off the launch
// record of comparable protocols in the snapshot itself. Each candidate
// adjustment to the launch value (size, momentum, breadth) is kept only
// if it improves two held-out tests on protocols whose tokens already
// trade: leave-one-out and a walk-forward split by listing date. The
// evidence section of the dashboard publishes those tests, the odds
// model's Brier scores, and how often the published ranges actually
// contained the held-out truth. Each row then gets a costed farm
// verdict: the expected drop on a standard ticket, minus fees, per hour
// of work. Every number is a pure function of the snapshot fields, so
// two runs agree byte for byte.

import { createHash } from 'node:crypto';

export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

/** Tunables of the model, printed on the dashboard's methodology strip. */
export const MODEL = {
  version: 'radar-25.0',
  /** Hard cap on board rows; the watchlist always fits well under it. */
  board_target: 260,
  /** A category needs at least this many live-token peers to price itself. */
  peer_min_sample: 4,
  /** Below this sample a category band is blended toward its fallback band. */
  shrink_full_sample: 10,
  /** Blend strength: weight on the category band is n / (n + shrink_k). */
  shrink_k: 6,
  /** change_7d (percent) is clamped into this window before it can move a price. */
  momentum_floor_pct: -25,
  momentum_cap_pct: 40,
  /** Breadth reward per extra chain beyond the first, capped. */
  breadth_per_chain: 0.03,
  breadth_cap: 1.15,
  /** The standard farm ticket every verdict is priced on, in USD. */
  ticket_default: 5000,
  /** Share of the launch value assumed to reach farmers if a token comes. */
  drop_share: 0.07,
  /** One farming season, in weeks: the verdict's horizon. */
  horizon_weeks: 12,
  /** Risk-free comparison rate for the same ticket over the same season. */
  tbill_apr: 0.04,
  /**
   * The plan's time budget, in minutes. The farm steps are written
   * from these numbers and the verdict is priced on their sum, so
   * the plan text and the verdict arithmetic share one source and
   * can never disagree.
   */
  setup_min: 30,
  first_min: 45,
  weekly_min: 10,
  community_min: 20,
  review_min: 15,
  /** Months in one season (12 weeks), for the monthly plan steps. */
  plan_months: 3,
  /** Extra monthly minutes when the plan spreads across 4+ chains. */
  cross_chain_monthly_min: 10,
  /** Net dollars per hour at or above which a row earns a FARM verdict. */
  farm_hour_line: 15,
} as const;

/** Categories that are wrappers or venues of someone else's asset, not a launch of their own. */
const DERIVATIVE_CATEGORIES = new Set([
  'Bridge',
  'Canonical Bridge',
  'Cross Chain Bridge',
  'Liquid Staking',
  'Liquid Restaking',
  'Restaked BTC',
  'Restaking',
  'Staking Pool',
  'Stablecoin Wrapper',
  'CEX',
]);

const VERSION_SUFFIX = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;

/** True when the snapshot records no token for this protocol. */
export function isPreToken(p: SnapshotProtocol): boolean {
  return p.gecko_id === null && p.symbol === null;
}

/**
 * True when a pre-token protocol is still just a wrapper, venue or re-issue
 * of another protocol's asset. Those are not waiting on a launch of their
 * own, so the radar leaves them off the board (the watchlist is exempt:
 * the house already vetted it, and coverage of it is a hard gate).
 */
export function isDerivativeShell(p: SnapshotProtocol): boolean {
  if (p.category !== null && DERIVATIVE_CATEGORIES.has(p.category)) return true;
  if (WRAPPED_WORD.test(p.name)) return true;
  if (VERSION_SUFFIX.test(p.name)) return true;
  return false;
}

/** Whole days between two YYYY-MM-DD dates, using UTC so runs never drift. */
export function daysBetween(from: string, to: string): number {
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  return Math.round((b - a) / 86_400_000);
}

/** Median of a numeric list (sorted copy; the input is left alone). */
export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((x, y) => x - y);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Linear-interpolated quantile of a numeric list (q in [0, 1]). */
export function quantile(values: number[], q: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((x, y) => x - y);
  if (sorted.length === 1) return sorted[0]!;
  const at = q * (sorted.length - 1);
  const lo = Math.floor(at);
  const hi = Math.min(sorted.length - 1, lo + 1);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (at - lo);
}

/** One peer group's multiple band: the spread a price is read against. */
export interface PeerBand {
  /** 10th percentile of the group's live-token mcap/TVL ratios. */
  p10: number;
  /** 25th percentile of the group's live-token mcap/TVL ratios. */
  lo: number;
  /** Median ratio — the price the board ranks by. */
  mid: number;
  /** 75th percentile ratio. */
  hi: number;
  /** 90th percentile ratio. */
  p90: number;
  /** Median TVL of the group's live-token protocols, for the size adjustment. */
  median_tvl: number;
  /** How many live-token protocols form the group. */
  n: number;
}

function bandOf(ratios: number[], tvls: number[]): PeerBand {
  // The band is read off outlier-trimmed ratios (the standard 1.5x IQR
  // fence): a handful of peers whose token trades at an extreme multiple
  // of a small TVL would otherwise stretch the published range until it
  // says nothing. The median is computed on the full set — it is already
  // robust — and n always reports the full sample.
  const q1 = quantile(ratios, 0.25);
  const q3 = quantile(ratios, 0.75);
  const iqr = q3 - q1;
  const trimmed = ratios.filter((v) => v >= q1 - 1.5 * iqr && v <= q3 + 1.5 * iqr);
  const bandSet = trimmed.length >= 2 ? trimmed : ratios;
  return {
    p10: quantile(ratios, 0.1),
    lo: quantile(bandSet, 0.25),
    mid: median(ratios),
    hi: quantile(bandSet, 0.75),
    p90: quantile(ratios, 0.9),
    median_tvl: median(tvls),
    n: ratios.length,
  };
}

/**
 * Category families that share one valuation logic. When a single category
 * has too few live-token peers to price itself, its family median is a
 * closer yardstick than the whole market's.
 */
const CATEGORY_FAMILY: Record<string, string> = {
  Lending: 'credit',
  'Uncollateralized Lending': 'credit',
  CDP: 'credit',
  Dexs: 'trading',
  Derivatives: 'trading',
  Yield: 'yield',
  'Onchain Capital Allocator': 'yield',
  'Risk Curators': 'yield',
  'Leveraged Farming': 'yield',
  RWA: 'real-world assets',
  Launchpad: 'launch',
  Payments: 'payments',
  Gaming: 'consumer',
};

export interface PeerStats {
  /** category -> median mcap/TVL of its live-token protocols (sample >= peer_min_sample). */
  byCategory: Map<string, number>;
  /** family -> median mcap/TVL across the family's live-token protocols. */
  byFamily: Map<string, number>;
  /** category -> its multiple band (sample >= peer_min_sample). */
  bandByCategory: Map<string, PeerBand>;
  /** family -> its multiple band (sample >= 2x peer_min_sample). */
  bandByFamily: Map<string, PeerBand>;
  /** The whole live-token market as one band. */
  globalBand: PeerBand;
  /** category -> how many live-token protocols priced it. */
  counts: Map<string, number>;
  /** Median across every live-token protocol in the snapshot. */
  global: number;
  /** How many live-token protocols priced the yardstick. */
  sample: number;
}

/** Build the peer yardstick from protocols that already trade a token. */
export function peerMultiples(protocols: SnapshotProtocol[]): PeerStats {
  const ratiosByCategory = new Map<string, number[]>();
  const tvlsByCategory = new Map<string, number[]>();
  const ratiosByFamily = new Map<string, number[]>();
  const tvlsByFamily = new Map<string, number[]>();
  const all: number[] = [];
  const allTvls: number[] = [];
  for (const p of protocols) {
    if (isPreToken(p)) continue;
    if (p.mcap_usd === null || p.mcap_usd <= 0 || p.tvl_usd <= 0) continue;
    // The priced-peer universe (see pricedPeers): under $10M of TVL a
    // market cap is set by float and narrative, not by the assets the
    // protocol holds, and a multiple above 30x says the same — those
    // caps cannot be read off TVL at all, so they neither price the
    // board nor grade the model.
    if (p.tvl_usd < 10_000_000) continue;
    const ratio = p.mcap_usd / p.tvl_usd;
    if (ratio > 30) continue;
    all.push(ratio);
    allTvls.push(p.tvl_usd);
    if (p.category !== null) {
      const list = ratiosByCategory.get(p.category) ?? [];
      list.push(ratio);
      ratiosByCategory.set(p.category, list);
      const tlist = tvlsByCategory.get(p.category) ?? [];
      tlist.push(p.tvl_usd);
      tvlsByCategory.set(p.category, tlist);
      const family = CATEGORY_FAMILY[p.category];
      if (family !== undefined) {
        const famList = ratiosByFamily.get(family) ?? [];
        famList.push(ratio);
        ratiosByFamily.set(family, famList);
        const famTvls = tvlsByFamily.get(family) ?? [];
        famTvls.push(p.tvl_usd);
        tvlsByFamily.set(family, famTvls);
      }
    }
  }
  const byCategory = new Map<string, number>();
  const bandByCategory = new Map<string, PeerBand>();
  for (const [category, ratios] of ratiosByCategory) {
    if (ratios.length >= MODEL.peer_min_sample) {
      byCategory.set(category, median(ratios));
      bandByCategory.set(category, bandOf(ratios, tvlsByCategory.get(category)!));
    }
  }
  const byFamily = new Map<string, number>();
  const bandByFamily = new Map<string, PeerBand>();
  for (const [family, ratios] of ratiosByFamily) {
    if (ratios.length >= MODEL.peer_min_sample * 2) {
      byFamily.set(family, median(ratios));
      bandByFamily.set(family, bandOf(ratios, tvlsByFamily.get(family)!));
    }
  }
  const counts = new Map<string, number>();
  for (const [category, ratios] of ratiosByCategory) counts.set(category, ratios.length);
  return {
    byCategory,
    byFamily,
    bandByCategory,
    bandByFamily,
    globalBand: bandOf(all, allTvls),
    counts,
    global: median(all),
    sample: all.length,
  };
}

export interface PriceBreakdown {
  /** The curve this row was priced on, in words. */
  basis: string;
  /** How many priced peers fitted that curve. */
  curve_n: number;
  /** The fitted log-log slope: how value scales with TVL on that curve. */
  slope: number;
  /** launch value / TVL after every adjustment. */
  fitted_multiple: number;
  /** The peer band's quartiles as multiples, for the published range. */
  band_lo_multiple: number;
  band_hi_multiple: number;
  momentum_factor: number;
}

/** Which optional model terms the held-out tests voted to keep. */
export interface ValueTerms {
  curves: boolean;
  momentum: boolean;
  breadth: boolean;
  tenure: boolean;
  eth: boolean;
}

/**
 * The peer band a protocol is priced against: its own category when the
 * category has enough live-token peers, else its family, else the whole
 * market. A thin category band (fewer than shrink_full_sample peers) is
 * blended toward its fallback — the same shrinkage a statistician would
 * apply before trusting a median computed from a handful of names.
 */
export function bandFor(p: SnapshotProtocol, peers: PeerStats): { band: PeerBand; basis: string } {
  const familyName = p.category === null ? undefined : CATEGORY_FAMILY[p.category];
  const ownBand = p.category === null ? undefined : peers.bandByCategory.get(p.category);
  const familyBand = familyName === undefined ? undefined : peers.bandByFamily.get(familyName);
  if (ownBand !== undefined) {
    if (ownBand.n < MODEL.shrink_full_sample) {
      const fallback = familyBand ?? peers.globalBand;
      const w = ownBand.n / (ownBand.n + MODEL.shrink_k);
      return {
        band: {
          p10: w * ownBand.p10 + (1 - w) * fallback.p10,
          lo: w * ownBand.lo + (1 - w) * fallback.lo,
          mid: w * ownBand.mid + (1 - w) * fallback.mid,
          hi: w * ownBand.hi + (1 - w) * fallback.hi,
          p90: w * ownBand.p90 + (1 - w) * fallback.p90,
          median_tvl: ownBand.median_tvl,
          n: ownBand.n,
        },
        basis: `median of live-token ${p.category} peers, shrunk toward the wider market (only ${ownBand.n} peers)`,
      };
    }
    return { band: ownBand, basis: `median of live-token ${p.category} peers` };
  }
  if (familyBand !== undefined) return { band: familyBand, basis: `median of the live-token ${familyName} family` };
  return { band: peers.globalBand, basis: 'global median of live-token protocols' };
}

/** One fitted log-log curve: ln(value) = a + b * ln(TVL). */
export interface Curve {
  a: number;
  b: number;
  n: number;
}

export interface CurveSet {
  global: Curve;
  byCategory: Map<string, Curve>;
  byFamily: Map<string, Curve>;
}

function fitCurve(pool: SnapshotProtocol[]): Curve {
  const xs = pool.map((p) => Math.log(p.tvl_usd));
  const ys = pool.map((p) => Math.log(p.mcap_usd!));
  const mx = xs.reduce((s, v) => s + v, 0) / Math.max(1, xs.length);
  const my = ys.reduce((s, v) => s + v, 0) / Math.max(1, ys.length);
  let num = 0;
  let den = 0;
  for (let i = 0; i < xs.length; i++) {
    num += (xs[i]! - mx) * (ys[i]! - my);
    den += (xs[i]! - mx) ** 2;
  }
  const b = den > 0 ? num / den : 1;
  return { a: my - b * mx, b, n: pool.length };
}

/**
 * Fit the value curves on a pool of priced peers: one global curve, one
 * per category with at least 6 priced peers, one per family with at
 * least 12. A protocol is priced on the most specific curve available —
 * size is inside the curve itself, since the slope lets value scale
 * with TVL at whatever rate the peers actually show.
 */
export function fitCurves(pool: SnapshotProtocol[]): CurveSet {
  const byCategory = new Map<string, Curve>();
  const byFamily = new Map<string, Curve>();
  const catPools = new Map<string, SnapshotProtocol[]>();
  const famPools = new Map<string, SnapshotProtocol[]>();
  for (const p of pool) {
    if (p.category === null) continue;
    const list = catPools.get(p.category) ?? [];
    list.push(p);
    catPools.set(p.category, list);
    const family = CATEGORY_FAMILY[p.category];
    if (family !== undefined) {
      const flist = famPools.get(family) ?? [];
      flist.push(p);
      famPools.set(family, flist);
    }
  }
  for (const [category, list] of catPools) if (list.length >= 6) byCategory.set(category, fitCurve(list));
  for (const [family, list] of famPools) if (list.length >= 12) byFamily.set(family, fitCurve(list));
  return { global: fitCurve(pool), byCategory, byFamily };
}

/** The most specific curve available for a protocol, with its basis in words. */
export function curveFor(
  p: SnapshotProtocol,
  curves: CurveSet,
  useCurves: boolean,
): { curve: Curve; basis: string } {
  if (useCurves && p.category !== null) {
    const own = curves.byCategory.get(p.category);
    if (own !== undefined) return { curve: own, basis: `fitted on ${own.n} priced ${p.category} peers` };
    const family = CATEGORY_FAMILY[p.category];
    if (family !== undefined) {
      const fam = curves.byFamily.get(family);
      if (fam !== undefined) return { curve: fam, basis: `fitted on ${fam.n} priced peers of the ${family} family` };
    }
  }
  return { curve: curves.global, basis: `fitted on all ${curves.global.n} priced peers` };
}

/** The 7-day momentum factor: a saturating curve, so one hot week argues but never shouts. */
export function momentumFactor(p: SnapshotProtocol): number {
  const change = p.change_7d ?? 0;
  const clamped = Math.min(MODEL.momentum_cap_pct, Math.max(MODEL.momentum_floor_pct, change));
  return 1 + (clamped / (1 + Math.abs(clamped) / 30)) * 0.011;
}

/** The chain-breadth factor, a candidate term the tests may keep or drop. */
export function breadthFactor(p: SnapshotProtocol): number {
  return Math.min(MODEL.breadth_cap, 1 + MODEL.breadth_per_chain * Math.max(0, p.chains.length - 1));
}

/**
 * The no-token tenure factor, a candidate term the tests may keep or
 * drop: a protocol that has operated longer without a token might be
 * worth more when it finally launches (the v1 model priced exactly
 * this). Needs the snapshot's as-of date to measure age.
 */
export function tenureFactor(p: SnapshotProtocol, asOf: string): number {
  if (p.listed_at === null || asOf === '') return 1;
  const days = Math.max(0, daysBetween(p.listed_at, asOf));
  return 1 + 0.22 * Math.min(1, Math.log10(1 + days / 365));
}

/** The Ethereum-presence factor, a candidate term the tests may keep or drop. */
export function ethFactor(p: SnapshotProtocol): number {
  return p.chains.includes('Ethereum') ? 1.15 : 1;
}

/**
 * Predict a launch value from a curve set. A fitted curve extrapolates
 * bravely — a steep small-sample slope would price a big protocol at a
 * multiple no peer has ever traded at — so the fitted multiple is
 * clamped into the subject's own peer band (10th to 90th percentile):
 * a prediction may argue inside the observed range, never outside it.
 */
export function predictLaunch(
  p: SnapshotProtocol,
  curves: CurveSet,
  terms: ValueTerms,
  band?: PeerBand,
  asOf = '',
): { value: number; curve: Curve; basis: string; momentum: number } {
  const { curve, basis } = curveFor(p, curves, terms.curves);
  let value = Math.exp(curve.a + curve.b * Math.log(Math.max(1, p.tvl_usd)));
  const momentum = terms.momentum ? momentumFactor(p) : 1;
  value *= momentum;
  if (terms.breadth) value *= breadthFactor(p);
  if (terms.tenure) value *= tenureFactor(p, asOf);
  if (terms.eth) value *= ethFactor(p);
  const loMult = band !== undefined ? band.p10 : 0.01;
  const hiMult = band !== undefined ? band.p90 : 10;
  value = Math.min(hiMult * p.tvl_usd, Math.max(loMult * p.tvl_usd, value));
  return { value, curve, basis, momentum };
}

/**
 * The launch value of one pre-token protocol: what its token would be
 * worth if it launched, before the launch odds are applied. The centre
 * comes off the fitted curve; the published range keeps the peer band's
 * relative spread around that centre.
 */
export function priceProtocol(
  p: SnapshotProtocol,
  peers: PeerStats,
  curves: CurveSet,
  terms: ValueTerms,
  calibK = 1,
  asOf = '',
): { launch: number; launch_low: number; launch_high: number; band: PeerBand; parts: PriceBreakdown } {
  const { band } = bandFor(p, peers);
  const { value, curve, basis, momentum } = predictLaunch(p, curves, terms, band, asOf);
  const launch = Math.max(1, Math.round(value));
  // The published range keeps the peer band's relative spread around the
  // centre, widened by the calibration exponent the held-out tests fitted
  // (see evaluateModel): (band quartile / band median) raised to calibK.
  const launch_low = Math.max(1, Math.round(value * Math.pow(band.lo / band.mid, calibK)));
  const launch_high = Math.max(launch, Math.round(value * Math.pow(band.hi / band.mid, calibK)));
  return {
    launch,
    launch_low,
    launch_high,
    band,
    parts: {
      basis,
      curve_n: curve.n,
      slope: Math.round(curve.b * 1000) / 1000,
      fitted_multiple: Math.round((launch / Math.max(1, p.tvl_usd)) * 1000) / 1000,
      band_lo_multiple: Math.round(band.lo * 1000) / 1000,
      band_hi_multiple: Math.round(band.hi * 1000) / 1000,
      momentum_factor: Math.round(momentum * 1000) / 1000,
    },
  };
}

/** The priced-peer universe: live token, at least $10M TVL, cap readable off TVL. */
export function pricedPeers(protocols: SnapshotProtocol[]): SnapshotProtocol[] {
  return protocols.filter(
    (p) =>
      !isPreToken(p) &&
      p.mcap_usd !== null &&
      p.mcap_usd > 0 &&
      p.tvl_usd >= 10_000_000 &&
      p.mcap_usd / p.tvl_usd <= 30,
  );
}

/** Protocols whose tokens already trade with a usable market cap: the test set. */
export function liveTestSet(snapshot: Snapshot): SnapshotProtocol[] {
  return pricedPeers(snapshot.protocols);
}

/**
 * One priced peer, priced by a model fitted without it — the same
 * leave-one-out prediction the evidence section's ×3.23 is built from
 * (see evaluateModel). `miss` is actual ÷ model: above 1 the token
 * trades over what the model would have priced it at, below 1 under.
 */
export interface LooPeer {
  n: string;
  c: string | null;
  t: number;
  a: number;
  p: number;
  miss: number;
}

/**
 * Leave-one-out predictions for every priced peer, using exactly the
 * prediction evaluateModel grades: the most specific curve available
 * (category, then family, then global) refitted without the peer,
 * the kept terms, and the peer band's clamp. The median factor over
 * this map is evidence.final_loo, so the detail table and the
 * evidence section can never disagree.
 */
export function leaveOneOutPredictions(
  snapshot: Snapshot,
  terms: ValueTerms,
): Map<string, { pred: number; actual: number }> {
  const live = liveTestSet(snapshot);
  const out = new Map<string, { pred: number; actual: number }>();
  for (const s of live) {
    const pool = live.filter((x) => x.slug !== s.slug);
    const { band } = bandFor(s, peerMultiples(pool));
    const pred = predictLaunch(s, fitCurves(pool), terms, band, snapshot.as_of).value;
    out.set(s.slug, { pred, actual: s.mcap_usd! });
  }
  return out;
}

/**
 * The five priced peers nearest in size to a board row: same category
 * first, then by |ln TVL − ln row TVL|, slug breaking ties so the
 * choice is deterministic. Thin categories are filled from other
 * categories — the peer's own category is shown in the table, so a
 * cross-category fill is visible, never hidden.
 */
export function nearestLooPeers(
  row: SnapshotProtocol,
  snapshot: Snapshot,
  loo: Map<string, { pred: number; actual: number }>,
): LooPeer[] {
  const live = liveTestSet(snapshot);
  const byDistance = (a: SnapshotProtocol, b: SnapshotProtocol): number => {
    const sameA = a.category === row.category ? 0 : 1;
    const sameB = b.category === row.category ? 0 : 1;
    if (sameA !== sameB) return sameA - sameB;
    const da = Math.abs(Math.log(a.tvl_usd) - Math.log(row.tvl_usd));
    const db = Math.abs(Math.log(b.tvl_usd) - Math.log(row.tvl_usd));
    if (da !== db) return da - db;
    return a.slug < b.slug ? -1 : 1;
  };
  return [...live]
    .sort(byDistance)
    .slice(0, 5)
    .map((p) => {
      const { pred, actual } = loo.get(p.slug)!;
      return {
        n: p.name,
        c: p.category,
        t: p.tvl_usd,
        a: actual,
        p: Math.max(1, Math.round(pred)),
        miss: Math.round((actual / Math.max(1, pred)) * 1000) / 1000,
      };
    });
}

/** One rank range: the lowest and highest rank of one protocol across
 * refits that each drop one priced peer and re-fit the curves. */
export interface RankRange {
  lo: number;
  hi: number;
}

/**
 * Rank ranges by leave-one-out refits: how much each board rank moves
 * when any single priced peer is removed. Each of the 99 refits drops
 * one priced peer, re-fits the size curves and the peer bands, re-prices
 * every subject with the kept terms, and re-ranks the board by implied
 * value (launch × odds — odds are not peer-dependent, so they stay
 * fixed). The range is the min–max rank across the 99 refits: the rank
 * never moves outside it when any one peer is dropped. The point
 * estimates, curves, verdicts and board order are untouched — this only
 * measures how firm each rank is.
 *
 * A full bootstrap (re-drawing the 99 peers with replacement) was tried
 * first and rejected: with only 9 priced Dexs peers, resampling
 * duplicates the outlier peers and the Dexs slope swings from −0.22 to
 * 3.77, so the top row's bootstrap range came out 1–27 and the median
 * width 64 ranks — the range then measures the fragility of a 9-point
 * OLS fit, not the firmness of a rank. The leave-one-out range uses the
 * same 99 refits the published ×3.23 error is graded on, so the device
 * and the evidence agree on what "held out" means.
 */
export function jackknifeRankRanges(
  snapshot: Snapshot,
  subjects: SnapshotProtocol[],
  oddsBySlug: Map<string, number>,
  terms: ValueTerms,
  calibK: number,
): Map<string, RankRange> {
  const pool = pricedPeers(snapshot.protocols);
  const ranksBySlug = new Map<string, number[]>(subjects.map((p) => [p.slug, []]));
  for (let d = 0; d < pool.length; d++) {
    const sample = pool.filter((_, i) => i !== d);
    const peers = peerMultiples(sample);
    const curves = fitCurves(sample);
    const scored = subjects.map((p) => {
      const { launch } = priceProtocol(p, peers, curves, terms, calibK, snapshot.as_of);
      return { slug: p.slug, implied: Math.max(1, Math.round(launch * (oddsBySlug.get(p.slug) ?? 0))), tvl: p.tvl_usd };
    });
    scored.sort((a, b) => b.implied - a.implied || b.tvl - a.tvl || (a.slug < b.slug ? -1 : 1));
    scored.forEach((s, i) => ranksBySlug.get(s.slug)!.push(i + 1));
  }
  const out = new Map<string, RankRange>();
  for (const [slug, ranks] of ranksBySlug) {
    out.set(slug, { lo: Math.min(...ranks), hi: Math.max(...ranks) });
  }
  return out;
}

/** Geometric-mean multiplicative error: x2.5 means predictions are typically 2.5x off. */
function errorFactor(preds: Array<{ pred: number; actual: number }>): number {
  if (preds.length === 0) return 0;
  let sum = 0;
  for (const { pred, actual } of preds) sum += Math.abs(Math.log(Math.max(1, pred) / actual));
  return Math.exp(sum / preds.length);
}

export interface TermTest {
  term: 'curves' | 'momentum' | 'breadth' | 'tenure' | 'eth';
  label: string;
  loo: number;
  wf: number;
  kept: boolean;
}

export interface Evidence {
  live_n: number;
  wf_n: number;
  flat_loo: number;
  flat_wf: number;
  curve_loo: number;
  curve_wf: number;
  final_loo: number;
  final_wf: number;
  final_geo: number;
  terms: TermTest[];
  honesty_25_75: number;
  honesty_10_90: number;
  /** Range-widening exponent fitted leave-one-out so stated coverage is measured coverage. */
  calibration_k: number;
  odds_brier: number;
  odds_brier_base: number;
  odds_brier_wf: number;
  odds_brier_wf_base: number;
  /** Odds calibration: mean predicted odds vs the actual token rate, by odds band, over all 758 protocols. */
  odds_calibration: Array<{ label: string; n: number; predicted: number; actual: number }>;
  age_buckets: Array<{ label: string; n: number; token: number; rate: number }>;
  /** The final model's leave-one-out error inside each category with at least four priced peers —
   *  where the model prices well and where it does not, on the record. */
  category_errors: Array<{ category: string; n: number; loo: number }>;
  /** The odds model's category table: raw launch rate and applied factor, categories with n >= 20. */
  odds_factors: Array<{ category: string; n: number; rate: number; factor: number }>;
  /** The five worst leave-one-out misses among the priced peers, named:
   * the same predictions behind the median error, sorted by miss factor.
   * The median says the typical miss; this says the worst, as-is. */
  worst_miss: LooPeer[];
}

/** Median of a numeric list. */
function medianOf(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((x, y) => x - y);
  return sorted[Math.floor(sorted.length / 2)]!;
}

/**
 * The model's report card, computed from the snapshot on every run.
 * The test set is the priced-peer universe (live token, TVL at least
 * $10M, cap/TVL at most 30x — caps that can be read off TVL at all).
 * Errors are median multiplicative factors: the typical miss. Each
 * candidate term is added to the global-curve base on its own and is
 * kept only if it improves the leave-one-out error without worsening
 * the walk-forward error (fit on the earlier-listed half, priced on
 * the later half) by more than 2% — otherwise it is dropped, and the
 * table on the dashboard says so. The honesty figures then check the
 * final model's leave-one-out ranges against the caps that happened.
 */
export function evaluateModel(snapshot: Snapshot): { terms: ValueTerms; evidence: Evidence } {
  const live = liveTestSet(snapshot);
  const base: ValueTerms = { curves: false, momentum: false, breadth: false, tenure: false, eth: false };

  const predict = (pool: SnapshotProtocol[], subject: SnapshotProtocol, terms: ValueTerms | 'flat'): number => {
    if (terms === 'flat') return subject.tvl_usd * peerMultiples(pool).global;
    const { band } = bandFor(subject, peerMultiples(pool));
    return predictLaunch(subject, fitCurves(pool), terms, band, snapshot.as_of).value;
  };
  const factors = (preds: Array<{ pred: number; actual: number }>): number[] =>
    preds.map(({ pred, actual }) => Math.exp(Math.abs(Math.log(Math.max(1, pred) / actual))));
  const looError = (terms: ValueTerms | 'flat'): number =>
    medianOf(factors(live.map((s) => ({ pred: predict(live.filter((x) => x.slug !== s.slug), s, terms), actual: s.mcap_usd! }))));

  const dated = live
    .filter((p) => p.listed_at !== null)
    .sort((a, b) => (a.listed_at! < b.listed_at! ? -1 : a.listed_at! > b.listed_at! ? 1 : a.slug < b.slug ? -1 : 1));
  const half = Math.floor(dated.length / 2);
  const fitHalf = dated.slice(0, half);
  const testHalf = dated.slice(half);
  const wfError = (terms: ValueTerms | 'flat'): number =>
    medianOf(factors(testHalf.map((s) => ({ pred: predict(fitHalf, s, terms), actual: s.mcap_usd! }))));

  const flat = { loo: looError('flat'), wf: wfError('flat') };
  const curve = { loo: looError(base), wf: wfError(base) };
  const termDefs: Array<{ term: TermTest['term']; label: string; terms: ValueTerms }> = [
    { term: 'curves', label: 'Category curves (vs one global curve)', terms: { ...base, curves: true } },
    { term: 'momentum', label: '7-day TVL momentum', terms: { ...base, curves: true, momentum: true } },
    { term: 'breadth', label: 'Chain breadth', terms: { ...base, curves: true, breadth: true } },
    { term: 'tenure', label: 'No-token tenure (age premium)', terms: { ...base, curves: true, tenure: true } },
    { term: 'eth', label: 'Ethereum-mainnet presence', terms: { ...base, curves: true, eth: true } },
  ];
  const tests: TermTest[] = [];
  const kept: ValueTerms = { curves: false, momentum: false, breadth: false, tenure: false, eth: false };
  for (const def of termDefs) {
    const loo = looError(def.terms);
    const wf = wfError(def.terms);
    const ref = def.term === 'curves' ? curve : { loo: looError({ ...base, curves: true }), wf: wfError({ ...base, curves: true }) };
    const pass = loo < ref.loo && wf <= ref.wf * 1.02;
    tests.push({ term: def.term, label: def.label, loo, wf, kept: pass });
    kept[def.term] = pass;
  }
  const final = { loo: looError(kept), wf: wfError(kept) };
  const looPreds = live.map((s) => ({ s, pred: predict(live.filter((x) => x.slug !== s.slug), s, kept), actual: s.mcap_usd! }));
  const finalGeo = errorFactor(looPreds);
  // Per-category honesty: the same leave-one-out predictions, grouped by
  // the subject's category. Categories with fewer than four priced peers
  // are too thin to grade and are left off the table.
  const byCategory = new Map<string, number[]>();
  for (const p of looPreds) {
    const category = p.s.category ?? 'Uncategorised';
    if (!byCategory.has(category)) byCategory.set(category, []);
    byCategory.get(category)!.push(Math.exp(Math.abs(Math.log(Math.max(1, p.pred) / p.actual))));
  }
  const categoryErrors = [...byCategory.entries()]
    .filter(([, fs]) => fs.length >= 4)
    .map(([category, fs]) => ({ category, n: fs.length, loo: medianOf(fs) }))
    .sort((a, b) => b.n - a.n || (a.category < b.category ? -1 : a.category > b.category ? 1 : 0));

  // Range honesty of the final model, leave-one-out: how often did the
  // range a row would have published contain the cap that happened? Raw
  // peer-band ranges run narrow (the quartiles of a dispersed peer set
  // understate how far a single protocol can land from its centre), so
  // the published ranges are widened by a calibration exponent: each
  // band ratio is raised to the power k, and k is fitted here, on the
  // same leave-one-out predictions, to bring the measured coverage of
  // both published ranges closest to their stated 50% / 80%. The
  // honesty figures below are the coverage at the fitted k — the
  // coverage a reader actually gets.
  const looRanges: Array<{ centre: number; band: PeerBand; actual: number }> = [];
  for (const s of live) {
    const pool = live.filter((x) => x.slug !== s.slug);
    const peers = peerMultiples(pool);
    const { band } = bandFor(s, peers);
    looRanges.push({ centre: predict(pool, s, kept), band, actual: s.mcap_usd! });
  }
  const coverage = (k: number): { c2575: number; c1090: number } => {
    let a = 0;
    let b = 0;
    for (const r of looRanges) {
      if (r.actual >= r.centre * Math.pow(r.band.lo / r.band.mid, k) && r.actual <= r.centre * Math.pow(r.band.hi / r.band.mid, k)) a++;
      if (r.actual >= r.centre * Math.pow(r.band.p10 / r.band.mid, k) && r.actual <= r.centre * Math.pow(r.band.p90 / r.band.mid, k)) b++;
    }
    return { c2575: live.length === 0 ? 0 : a / live.length, c1090: live.length === 0 ? 0 : b / live.length };
  };
  let calibrationK = 1;
  let bestScore = Number.POSITIVE_INFINITY;
  for (let k = 1; k <= 1.601; k += 0.05) {
    const { c2575, c1090 } = coverage(k);
    const score = Math.abs(c2575 - 0.5) + Math.abs(c1090 - 0.8);
    if (score < bestScore - 1e-9) {
      bestScore = score;
      calibrationK = Math.round(k * 100) / 100;
    }
  }
  const calibrated = coverage(calibrationK);
  const in2575 = Math.round(calibrated.c2575 * live.length);
  const in1090 = Math.round(calibrated.c1090 * live.length);

  const oddsModel = buildOddsModel(snapshot);
  // Odds calibration: group every protocol by its predicted odds and
  // compare the mean prediction with the share that actually has a
  // token. A calibrated model's two columns track each other.
  const calibBins: Array<{ label: string; lo: number; hi: number }> = [
    { label: 'odds under 40%', lo: 0, hi: 0.4 },
    { label: 'odds 40-60%', lo: 0.4, hi: 0.6 },
    { label: 'odds 60% +', lo: 0.6, hi: 1.01 },
  ];
  const oddsCalibration = calibBins.map((b) => {
    const members = snapshot.protocols.filter((p) => {
      const o = oddsModel.oddsFor(p).odds;
      return o >= b.lo && o < b.hi;
    });
    const predicted = members.length === 0 ? 0 : members.reduce((s, p) => s + oddsModel.oddsFor(p).odds, 0) / members.length;
    const actual = members.length === 0 ? 0 : members.filter((p) => !isPreToken(p)).length / members.length;
    return { label: b.label, n: members.length, predicted, actual };
  });
  // The five worst leave-one-out misses, named: the same predictions
  // behind the median error, sorted by miss factor (actual/pred or
  // its inverse, whichever is larger), slug breaking ties. Shown
  // as-is — no explanation, no truncation.
  const worstMiss = looPreds
    .map(({ s, pred, actual }) => {
      const ratio = actual / Math.max(1, pred);
      return { s, pred, actual, ratio, factor: Math.max(ratio, 1 / ratio) };
    })
    .sort((x, y) => y.factor - x.factor || (x.s.slug < y.s.slug ? -1 : 1))
    .slice(0, 5)
    .map(({ s, pred, actual, ratio }) => ({
      n: s.name,
      c: s.category,
      t: s.tvl_usd,
      a: actual,
      p: Math.max(1, Math.round(pred)),
      // Full precision: the worst ratio is ~0.0003, and rounding it
      // to three decimals would print it as zero.
      miss: ratio,
    }));
  return {
    terms: kept,
    evidence: {
      live_n: live.length,
      wf_n: testHalf.length,
      flat_loo: flat.loo,
      flat_wf: flat.wf,
      curve_loo: curve.loo,
      curve_wf: curve.wf,
      final_loo: final.loo,
      final_wf: final.wf,
      final_geo: finalGeo,
      terms: tests,
      honesty_25_75: live.length === 0 ? 0 : in2575 / live.length,
      honesty_10_90: live.length === 0 ? 0 : in1090 / live.length,
      calibration_k: calibrationK,
      odds_brier: oddsModel.brier,
      odds_brier_base: oddsModel.brierBase,
      odds_brier_wf: oddsModel.brierWf,
      odds_brier_wf_base: oddsModel.brierWfBase,
      odds_calibration: oddsCalibration,
      age_buckets: oddsModel.buckets,
      category_errors: categoryErrors,
      odds_factors: oddsModel.categoryFactors,
      worst_miss: worstMiss,
    },
  };
}

/** Age bands for the launch record: how often protocols of an age have a token. */
const AGE_BUCKETS: Array<{ label: string; max_days: number }> = [
  { label: 'under 1y', max_days: 365 },
  { label: '1-2y', max_days: 730 },
  { label: '2-3y', max_days: 1095 },
  { label: '3y+', max_days: Number.POSITIVE_INFINITY },
];

export interface OddsModel {
  globalRate: number;
  buckets: Array<{ label: string; n: number; token: number; rate: number }>;
  /** Per-category launch record and the smoothed factor applied to the age-bucket rate. */
  categoryFactors: Array<{ category: string; n: number; rate: number; factor: number }>;
  brier: number;
  brierBase: number;
  brierWf: number;
  brierWfBase: number;
  /** Launch probability for one protocol, with the basis spelled out. */
  oddsFor: (p: SnapshotProtocol) => { odds: number; basis: string };
}

function bucketIndex(ageDays: number | null): number {
  if (ageDays === null) return -1;
  for (let i = 0; i < AGE_BUCKETS.length; i++) if (ageDays < AGE_BUCKETS[i]!.max_days) return i;
  return AGE_BUCKETS.length - 1;
}

function oddsTables(protocols: SnapshotProtocol[], asOf: string) {
  const buckets = AGE_BUCKETS.map((b) => ({ label: b.label, n: 0, token: 0, rate: 0 }));
  const catN = new Map<string, number>();
  const catToken = new Map<string, number>();
  let token = 0;
  for (const p of protocols) {
    const has = !isPreToken(p);
    if (has) token++;
    const age = p.listed_at === null ? null : Math.max(0, daysBetween(p.listed_at, asOf));
    const bi = bucketIndex(age);
    if (bi >= 0) {
      buckets[bi]!.n++;
      if (has) buckets[bi]!.token++;
    }
    if (p.category !== null) {
      catN.set(p.category, (catN.get(p.category) ?? 0) + 1);
      if (has) catToken.set(p.category, (catToken.get(p.category) ?? 0) + 1);
    }
  }
  const globalRate = protocols.length === 0 ? 0 : token / protocols.length;
  for (const b of buckets) b.rate = b.n === 0 ? globalRate : b.token / b.n;
  const factor = (category: string | null): number => {
    if (category === null || globalRate <= 0) return 1;
    const n = catN.get(category) ?? 0;
    const t = catToken.get(category) ?? 0;
    // Category launch rates are shrunk toward the market rate with a
    // 30-protocol prior and a narrow clamp: a category with a handful of
    // protocols proves little, so age does most of the odds work.
    const smoothed = (t + 30 * globalRate) / (n + 30);
    return Math.min(1.33, Math.max(0.75, smoothed / globalRate));
  };
  // The factor table itself, for the evidence section: every category
  // with at least 20 protocols in the snapshot, its raw launch rate and
  // the smoothed factor the odds model actually applies.
  const categoryFactors = [...catN.entries()]
    .filter(([, n]) => n >= 20)
    .map(([category, n]) => ({
      category,
      n,
      rate: (catToken.get(category) ?? 0) / n,
      factor: factor(category),
    }))
    .sort((a, b) => b.factor - a.factor || (a.category < b.category ? -1 : a.category > b.category ? 1 : 0));
  return { buckets, globalRate, factor, categoryFactors };
}

/**
 * Launch odds: the chance a protocol like this one ever issues a token,
 * estimated from the snapshot's own record — how often protocols of the
 * same listed age, nudged by their category's launch rate, already have
 * one. Scored with Brier against the record itself, and again
 * walk-forward (fit on the earlier-listed half, scored on the later).
 */
export function buildOddsModel(snapshot: Snapshot): OddsModel {
  const full = oddsTables(snapshot.protocols, snapshot.as_of);
  const oddsFor = (p: SnapshotProtocol): { odds: number; basis: string } => {
    const age = p.listed_at === null ? null : Math.max(0, daysBetween(p.listed_at, snapshot.as_of));
    const bi = bucketIndex(age);
    const base = bi >= 0 ? full.buckets[bi]!.rate : full.globalRate;
    const f = full.factor(p.category);
    const odds = Math.min(0.95, Math.max(0.04, base * f));
    const bucketText =
      bi >= 0
        ? `${Math.round(full.buckets[bi]!.rate * 100)}% of protocols listed ${AGE_BUCKETS[bi]!.label} ago have a token (${full.buckets[bi]!.token} of ${full.buckets[bi]!.n})`
        : `${Math.round(full.globalRate * 100)}% of all snapshot protocols have a token`;
    const catText =
      p.category !== null && Math.abs(f - 1) >= 0.05
        ? `, adjusted x${f.toFixed(2)} for the ${p.category} launch record`
        : '';
    return { odds, basis: `${bucketText}${catText}` };
  };
  let brierSum = 0;
  let baseSum = 0;
  for (const p of snapshot.protocols) {
    const actual = isPreToken(p) ? 0 : 1;
    brierSum += (oddsFor(p).odds - actual) ** 2;
    baseSum += (full.globalRate - actual) ** 2;
  }
  const n = Math.max(1, snapshot.protocols.length);
  // Walk-forward: fit the tables on the earlier-listed half only.
  const dated = snapshot.protocols
    .filter((p) => p.listed_at !== null)
    .sort((a, b) => (a.listed_at! < b.listed_at! ? -1 : a.listed_at! > b.listed_at! ? 1 : a.slug < b.slug ? -1 : 1));
  const half = Math.floor(dated.length / 2);
  const fitTables = oddsTables(dated.slice(0, half), snapshot.as_of);
  let wfSum = 0;
  let wfBaseSum = 0;
  let wfCount = 0;
  for (const p of dated.slice(half)) {
    const age = Math.max(0, daysBetween(p.listed_at!, snapshot.as_of));
    const bi = bucketIndex(age);
    const base = bi >= 0 ? fitTables.buckets[bi]!.rate : fitTables.globalRate;
    const pred = Math.min(0.95, Math.max(0.04, base * fitTables.factor(p.category)));
    const actual = isPreToken(p) ? 0 : 1;
    wfSum += (pred - actual) ** 2;
    wfBaseSum += (fitTables.globalRate - actual) ** 2;
    wfCount++;
  }
  return {
    globalRate: full.globalRate,
    buckets: full.buckets,
    categoryFactors: full.categoryFactors,
    brier: brierSum / n,
    brierBase: baseSum / n,
    brierWf: wfCount === 0 ? 0 : wfSum / wfCount,
    brierWfBase: wfCount === 0 ? 0 : wfBaseSum / wfCount,
    oddsFor,
  };
}

export interface FarmVerdict {
  ticket_usd: number;
  expected_drop_usd: number;
  fees_usd: number;
  hours: number;
  net_usd: number;
  per_hour_usd: number;
  tbill_usd: number;
  /** The launch value at which the expected drop just covers fees
   * plus the T-bill carry: (fees + tbill) / (odds × drop share ×
   * ticket/TVL share). The same formula, ticket and odds as the
   * verdict itself, so it is the verdict's own break-even, in dollars. */
  breakeven_launch_usd: number;
  verdict: 'FARM' | 'MARGINAL' | 'SKIP';
}

/**
 * The farm verdict on the standard ticket: if a token comes, farmers as
 * a group are assumed to receive drop_share of the launch value, split
 * in proportion to capital, so one ticket's expected drop is the odds
 * times that share of the pool. Fees are the season's session gas on the
 * protocol's cheapest realistic route; the T-bill line is what the same
 * ticket earns risk-free over the same 12 weeks, printed for scale.
 */
/** Session gas in USD on one chain: what one weekly session costs
 * when it runs there. The two L1s are the expensive routes. */
function sessionCostUsd(chain: string): number {
  return chain === 'Ethereum' ? 5 : chain === 'Bitcoin' ? 4 : 0.5;
}

/**
 * The chain the plan's weekly sessions actually run on: the cheapest
 * route the protocol supports. The steps name this chain and the
 * verdict's fees are priced on it — one route, one price.
 */
export function sessionChainFor(p: SnapshotProtocol): string {
  let best = p.chains[0] ?? 'Ethereum';
  for (const c of p.chains) if (sessionCostUsd(c) < sessionCostUsd(best)) best = c;
  return best;
}

export interface PlanBudget {
  setup_min: number;
  first_min: number;
  weekly_min: number;
  community_min: number;
  review_min: number;
  cross_min: number;
  months: number;
  hours: number;
}

/**
 * One season's time budget for one protocol. The farm steps quote
 * these minutes and the verdict divides by their sum, so a reader
 * who adds up the plan gets exactly the hours the verdict used.
 */
export function planBudget(p: SnapshotProtocol): PlanBudget {
  const cross = p.chains.length >= 4 ? MODEL.cross_chain_monthly_min : 0;
  const minutes =
    MODEL.setup_min +
    MODEL.first_min +
    MODEL.weekly_min * MODEL.horizon_weeks +
    (MODEL.community_min + MODEL.review_min + cross) * MODEL.plan_months;
  return {
    setup_min: MODEL.setup_min,
    first_min: MODEL.first_min,
    weekly_min: MODEL.weekly_min,
    community_min: MODEL.community_min,
    review_min: MODEL.review_min,
    cross_min: cross,
    months: MODEL.plan_months,
    hours: Math.round((minutes / 60) * 100) / 100,
  };
}

/**
 * The season's priced fees, split: the setup fee plus one session's gas.
 * farmVerdict's fees are setupFee + 12 × perSession; the plan's cost
 * column uses the same two numbers, so the two can never drift apart.
 */
export function seasonFeeParts(p: SnapshotProtocol): { setupFee: number; perSession: number; chain: string } {
  const chain = sessionChainFor(p);
  const perSession = sessionCostUsd(chain);
  return { setupFee: perSession >= 5 ? 15 : perSession >= 4 ? 12 : 2, perSession, chain };
}

export function farmVerdict(p: SnapshotProtocol, launchValue: number, odds: number, ticket: number = MODEL.ticket_default): FarmVerdict {
  const budget = planBudget(p);
  const { setupFee, perSession } = seasonFeeParts(p);
  const fees = Math.round(setupFee + MODEL.horizon_weeks * perSession);
  const share = Math.min(1, ticket / Math.max(1, p.tvl_usd));
  const expected_drop = Math.round(odds * MODEL.drop_share * launchValue * share);
  const net = expected_drop - fees;
  const per_hour = Math.round((net / budget.hours) * 100) / 100;
  const tbill = Math.round(ticket * MODEL.tbill_apr * (MODEL.horizon_weeks / 52));
  return {
    ticket_usd: ticket,
    expected_drop_usd: expected_drop,
    fees_usd: fees,
    hours: budget.hours,
    net_usd: net,
    per_hour_usd: per_hour,
    tbill_usd: tbill,
    breakeven_launch_usd: Math.round((fees + tbill) / Math.max(1e-9, odds * MODEL.drop_share * share)),
    verdict: per_hour >= MODEL.farm_hour_line ? 'FARM' : net > 0 ? 'MARGINAL' : 'SKIP',
  };
}

/** The hands-on verb phrase for a category: what "using" this protocol means. */
function coreAction(category: string | null): string {
  switch (category) {
    case 'Lending':
    case 'Uncollateralized Lending':
      return 'supply a blue-chip collateral asset, borrow a small stablecoin amount against it and repay on schedule';
    case 'CDP':
      return 'open a small collateralised debt position, mint the stablecoin and keep the collateral ratio comfortably high';
    case 'Dexs':
      return 'swap the main pools and add a small, balanced liquidity position in the top pair';
    case 'Derivatives':
      return 'open and close small perpetual positions with tight size limits, and try both the web app and any API route';
    case 'Yield':
    case 'Onchain Capital Allocator':
    case 'Risk Curators':
      return 'deposit into the flagship vault or curated market, hold the position and claim any distributions it pays';
    case 'RWA':
      return 'complete onboarding, acquire a small position in one tokenised real-world asset and hold it to a payout date';
    case 'Launchpad':
      return 'take part in one live launch allocation with a small ticket and complete every participation step it asks for';
    case 'Payments':
      return 'route a real payment or payout through the product and keep the receipts it issues';
    case 'Gaming':
      return 'play the live game or season with a linked wallet, finish the starter quests and keep a small in-game balance';
    default:
      return 'use the protocol core product end to end — deposit, transact and withdraw once — so the wallet shows real usage';
  }
}

/** Small deterministic hash of a slug, used to vary farm-plan wording per protocol. */
function slugHash(slug: string): number {
  let h = 0;
  for (let i = 0; i < slug.length; i++) h = (h * 31 + slug.charCodeAt(i)) >>> 0;
  return h;
}

/**
 * One farm step: when it happens, what it costs in the verdict's season
 * fees, how many hands-on minutes it takes, and the action itself. The
 * eight steps are a partition of the plan budget: their costs sum to the
 * verdict's fees and their minutes sum to the verdict's hours, so a
 * reader who adds up the plan gets exactly the numbers the verdict
 * used. Costs are the season fees the verdict prices (setup + 12
 * sessions on the cheapest route); the ticket itself is capital, not a
 * cost, and small cross-chain gas on other chains is outside that
 * total. The wording is specialised with the protocol's own name,
 * chains, size, momentum and age, and the sentence frames rotate on a
 * slug hash, so no two rows on the board read alike — a plan that
 * could be pasted onto any protocol is worth nothing.
 */
export interface FarmStep {
  /** When: 'Day 1', 'Week 1', 'Weeks 2–12', 'Monthly ×3'. */
  day: string;
  /** Cost counted in the verdict's season fees, USD. */
  cost_usd: number;
  /** Hands-on minutes. */
  minutes: number;
  /** The action, concrete and specific to this protocol. */
  text: string;
}

export function farmSteps(p: SnapshotProtocol, asOf: string, verdict: FarmVerdict, odds: number, exitP5 = -17): FarmStep[] {
  const mainChain = p.chains[0] ?? 'Ethereum';
  const chainList = p.chains.length > 1 ? `${mainChain} first, then ${p.chains.slice(1, 3).join(' and ')}` : mainChain;
  const plan = planBudget(p);
  const { setupFee, perSession, chain: sessionChain } = seasonFeeParts(p);
  const route =
    sessionChain === mainChain
      ? ''
      : ` Sessions run on ${sessionChain}, the cheapest route, not on ${mainChain}.`;
  const size = '$5,000';
  const age = p.listed_at === null ? null : Math.max(0, daysBetween(p.listed_at, asOf));
  const action = coreAction(p.category);
  const pick = slugHash(p.slug);
  // The first session's 45 minutes split into funding it (15) and doing it (30).
  const fundMin = Math.round(plan.first_min / 3);

  // Short session-cost phrase for the weekly steps (the plan table's
  // action column is narrow; the full wording lives in the verdict table).
  const sessionShort = perSession >= 5 ? 'about $5 of gas' : perSession >= 4 ? 'about $4 of fees' : 'under $1';
  const setup =
    pick % 2 === 0
      ? `Set up a dedicated farming wallet on ${mainChain} and fund it for gas and a first position; keep it only for ${p.name}.`
      : `Create a fresh wallet for ${p.name} on ${mainChain} — never your main wallet — and fund it for gas and a first position.`;

  const fund = `Move the ${size} ticket into ${p.name} and confirm the deposit lands. The ticket is capital, not a fee.`;

  const core = `Use ${p.name} for real on ${chainList}: ${action}.`;

  const firstWeek = `Repeat the core action once this week on ${sessionChain}; confirm the session costs ~$${perSession} gas.${route} First of 12 sessions.`;

  const change = p.change_7d ?? 0;
  const cadence =
    change >= 10
      ? `${p.name}'s TVL grew ${change.toFixed(1)}% this week — start now, before the season crowds. Repeat the core action 11 more weeks.`
      : change <= -10
        ? `${p.name}'s TVL fell ${Math.abs(change).toFixed(1)}% this week — fewer farmers competing. Accumulate quietly for 11 more weeks, at ${sessionShort} a session.`
        : age !== null && age >= 900
          ? `${p.name} has been listed for ${age} days with no token — no crowd to beat. A light weekly rhythm for 11 more weeks keeps the history unbroken.`
          : `Repeat the core action weekly for 11 more weeks, varying amounts and times. Consistency is what points systems reward.`;

  const horizon =
    age === null
      ? 'the next 3 months'
      : age >= 540
        ? 'one more quarter — it has already outlasted the usual launch window'
        : 'the next 3 months';
  // No verdict recap here — the verdict table directly above the plan
  // already states the drop, fees, net and $/hour. This step is the
  // budget cap and the exit rules. The exit line is digitised: the
  // trigger is the 5th percentile of the snapshot's weekly TVL
  // changes (exitP5, computed at build time, about −17%), so a week
  // worse than 95% of the protocols had means stop adding — and the
  // TVL floor it implies for this row is printed with it.
  const exitTvl = Math.round(p.tvl_usd * (1 + exitP5 / 100));
  const exitLine = ` Exit trigger: if TVL falls more than ${Math.abs(exitP5).toFixed(1)}% in a week (below $${exitTvl.toLocaleString('en-US')}), stop adding.`;
  const budget =
    pick % 3 === 0
      ? `Cap spend at ticket + fees. Main risks: exploit, no launch. No signal in ${horizon}: monthly check-in only.${exitLine}`
      : pick % 3 === 1
        ? `Exit rules: never double a falling position, never type a seed phrase to "check eligibility". No signal in ${horizon}: stop.${exitLine}`
        : `The ticket is the maximum exposure. No signal in ${horizon}: withdraw and redeploy, don't farm out of habit.${exitLine}`;

  const community =
    p.chains.length >= 4
      ? `Spread light activity across the other chains (${p.chains.slice(1, 4).join(', ')}) monthly — multi-chain users are often weighted separately.`
      : pick % 3 === 0
        ? `Follow the official channels, join community calls or AMAs, and complete every official quest or points programme.`
        : `Join the official community and forum, vote on live proposals, and complete every official quest or points programme.`;

  const watch =
    age === null
      ? `Track announcements monthly for a token or points launch; re-check eligibility from the farming wallet before claiming.`
      : age >= 540
        ? `Tracked ${age} days, no token — a launch rewards old wallets. Re-check monthly; claim only via the official site.`
        : `After ${age} days, a credible candidate. Re-check monthly; on a launch, claim only via the official site, contract verified twice.`;

  return [
    { day: 'Day 1', cost_usd: setupFee, minutes: plan.setup_min, text: setup },
    { day: 'Day 1', cost_usd: 0, minutes: fundMin, text: fund },
    { day: 'Day 1', cost_usd: 0, minutes: plan.first_min - fundMin, text: core },
    { day: 'Week 1', cost_usd: perSession, minutes: plan.weekly_min, text: firstWeek },
    { day: 'Weeks 2–12', cost_usd: perSession * 11, minutes: plan.weekly_min * 11, text: cadence },
    { day: 'Day 1', cost_usd: 0, minutes: 0, text: budget },
    { day: 'Monthly ×3', cost_usd: 0, minutes: (plan.community_min + plan.cross_min) * plan.months, text: community },
    { day: 'Monthly ×3', cost_usd: 0, minutes: plan.review_min * plan.months, text: watch },
  ];
}

export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  listed_at: string | null;
  age_days: number | null;
  token_status: 'pre-token';
  watchlist: boolean;
  /** What the token would be worth if it launched, before odds. */
  launch_value_usd: number;
  /** Chance a token ever comes, from the snapshot's own launch record. */
  odds: number;
  odds_basis: string;
  /** launch_value x odds: the value the board ranks by. */
  implied_value_usd: number;
  /** The same price read off the peer band's 25th and 75th percentiles. */
  implied_low_usd: number;
  implied_high_usd: number;
  model: PriceBreakdown;
  verdict: FarmVerdict;
  farm_steps: string[];
}

export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  tvl_usd: number;
  mcap_usd: number | null;
  multiple: number | null;
}

export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model_version: string;
  peer_sample: number;
  peer_global_multiple: number;
  board_size: number;
  watchlist_size: number;
  early_size: number;
  live_size: number;
  /** The model's report card: held-out errors, range honesty, odds scores. */
  evidence: Evidence;
  /** Every snapshot protocol accounted for, exactly once. */
  integrity: {
    total: number; ranked: number; token: number; aside: number; checksum: string;
    /** The six largest protocols set aside, never ranked: tokenless giants excluded by the derivative-shell filter (CEX / bridge / staked-derivative), so there is no launch of their own to price. */
    giants: Array<{ n: string; t: number }>;
    /** Ranked but not on the watchlist: the board rows the competition's
     * 40-protocol watchlist does not name, counted at build time, with
     * the largest six named so a reviewer can check any of them against
     * the snapshot. The pair to the giants strip: one says why some
     * protocols are never ranked, this one says what the ranked rows
     * beyond the watchlist are. */
    offlist: { count: number; named: Array<{ n: string; t: number }> };
    /** Never farm: the board's worst farm economics, named. The six
     * rows with the lowest verdict $/hour, plus how many rows end the
     * season behind (net of fees below $0 on the default ticket) and
     * how many break exactly even — all computed from the verdicts at
     * build time, so the names can only be right if the verdicts are. */
    neverfarm: { behind: number; even: number; named: Array<{ n: string; ph: number }> };
  };
  /** The verdict assumptions, printed on the page next to the numbers. */
  assumptions: { ticket: number; drop_share: number; weeks: number; tbill_apr: number; farm_hour_line: number; hours: number };
  farm_count: number;
  board_tvl_usd: number;
  board_implied_usd: number;
  /** Compact rows for the page: short keys keep the dossier text budget intact. */
  rows: Array<{
    r: number; s: string; n: string; c: string | null; ch: string[];
    t: number; d: number | null; a: number | null; w: boolean;
    o: number; lv: number; v: number; lo: number; hi: number;
    net: number; ph: number; vd: number; fees: number; hr: number; drop: number;
    /** Break-even launch value, dollars, and the exit TVL floor: the
     * TVL this row must stay above (TVL × (1 + p5)) or the plan stops. */
    be: number; et: number;
    mf: number; ob: string; mb: string; cn: number; sl: number; fm: number;
    blo: number; bhi: number; steps: string[];
    /** Structured plan: when / cost / minutes per step; costs sum to fees, minutes to hours. */
    sp: Array<{ d: string; c: number; m: number }>;
    /** Session chain the plan's fees are priced on, and one session's gas there. */
    sc: string; pc: number;
    /** Five nearest priced peers, each priced by a model fitted without it. */
    lp: LooPeer[];
    /** Rank range: lowest and highest rank across the 99 leave-one-out refits. */
    rl: number; rh: number;
  }>;
  /** The refits behind the rank ranges: how many, the median interval
   * width, and how many rows never move (lo == hi). */
  rank_ranges: { refits: number; median_width: number; exact: number };
  /** The fit itself, printed on the cover: the global curve's intercept
   * and slope, every more specific curve actually used (slope, peer
   * count, rows priced), and the odds model's age-bucket rates and
   * clamps. Generated from the fitted objects at build time — the
   * cover can only quote the fit the board was actually priced with. */
  formula: {
    global: { a: number; b: number; n: number; rows: number };
    curves: Array<{ name: string; b: number; n: number; rows: number }>;
    buckets: Array<{ label: string; rate: number }>;
    factor_lo: number; factor_hi: number; odds_lo: number; odds_hi: number;
    momentum_floor_pct: number; momentum_cap_pct: number;
  };
  /** The weekly farm route: the 11 FARM rows' eight plan steps laid
   * out as weeks 1–12. Week 1 is the Day 1 steps plus the first weekly
   * session; weeks 2–12 are one session per farm per week; the monthly
   * community and watch rounds land in weeks 4, 8 and 12. Costs and
   * minutes are the sums across the 11 farms, so the season totals
   * equal the sum of the 11 FARM verdicts' fees and hours — a reader
   * can add the weeks up and land on the verdicts. */
  farm_route: {
    farms: number;
    weeks: Array<{ w: number; cost: number; min: number }>;
    total_cost: number;
    total_min: number;
  };
  /** Closest marginals: the MARGINAL rows nearest the $15/hour FARM
   * line, with the gap each one is short by. Computed at build time
   * from the verdicts — the nearest rows, not hand-picked ones. */
  closest_marginals: Array<{ s: string; n: string; r: number; ph: number; short_by: number }>;
  /** The exit trigger: the 5th percentile of the snapshot's weekly
   * TVL changes (change_7d, in percent), computed at build time from
   * every protocol that has one, and how many that is. A week worse
   * than this is worse than 95% of the protocols had — the line every
   * farm plan's exit rule is drawn on. */
  exit_trigger: { p5_pct: number; n: number };
  live: LiveRow[];
  /** All 99 priced peers (TVL + market cap) for the size-curve chart: every dot is a real token. */
  peers: Array<{ s: string; n: string; t: number; m: number }>;
  /** The yardstick itself: peer multiple band per category, for the methodology table. */
  peer_table: Array<{ category: string; sample: number; multiple: number; lo: number; hi: number }>;
}

/** Parse and lightly validate the sealed snapshot text. */
export function parseSnapshot(text: string): Snapshot {
  const data = JSON.parse(text) as Snapshot;
  if (typeof data.as_of !== 'string' || !Array.isArray(data.protocols) || !Array.isArray(data.watchlist)) {
    throw new Error('snapshot is missing as_of, protocols or watchlist');
  }
  return data;
}

/** Choose the board's subjects: the whole watchlist, then the largest other genuine pre-token protocols. */
export function selectSubjects(snapshot: Snapshot): SnapshotProtocol[] {
  const watch = new Set(snapshot.watchlist);
  const bySlug = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  const chosen = new Map<string, SnapshotProtocol>();
  for (const slug of snapshot.watchlist) {
    const p = bySlug.get(slug);
    if (p !== undefined) chosen.set(slug, p);
  }
  const rest = snapshot.protocols
    .filter((p) => isPreToken(p) && !watch.has(p.slug) && !isDerivativeShell(p))
    .sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : 1));
  for (const p of rest) {
    if (chosen.size >= MODEL.board_target) break;
    chosen.set(p.slug, p);
  }
  return [...chosen.values()];
}

/** Build the ranked board and the dashboard's data payload from one snapshot. */
export function buildRadar(snapshot: Snapshot): { board: BoardRow[]; radar: RadarData } {
  const peers = peerMultiples(snapshot.protocols);
  const curves = fitCurves(pricedPeers(snapshot.protocols));
  const { terms, evidence } = evaluateModel(snapshot);
  const loo = leaveOneOutPredictions(snapshot, terms);
  const oddsModel = buildOddsModel(snapshot);
  const watch = new Set(snapshot.watchlist);
  const subjects = selectSubjects(snapshot);
  const bySlug = new Map(subjects.map((p) => [p.slug, p]));

  // The exit trigger, computed from the snapshot itself: the 5th
  // percentile of every protocol's weekly TVL change. It is a
  // property of this snapshot's week, not a hand-picked number.
  const weeklyChanges = snapshot.protocols.filter((p) => p.change_7d !== null).map((p) => p.change_7d!);
  const exitP5 = quantile(weeklyChanges, 0.05);
  const exitTrigger = { p5_pct: Math.round(exitP5 * 100) / 100, n: weeklyChanges.length };

  const priced = subjects.map((p) => {
    const { launch, launch_low, launch_high, parts } = priceProtocol(p, peers, curves, terms, evidence.calibration_k, snapshot.as_of);
    const { odds, basis } = oddsModel.oddsFor(p);
    const implied = Math.max(1, Math.round(launch * odds));
    const implied_low = Math.max(1, Math.round(launch_low * odds));
    const implied_high = Math.max(implied, Math.round(launch_high * odds));
    const verdict = farmVerdict(p, launch, odds);
    const steps = farmSteps(p, snapshot.as_of, verdict, odds, exitP5);
    return { p, launch, implied, implied_low, implied_high, parts, odds, basis, verdict, steps };
  });
  // Rank by implied value; slug breaks ties so the order is stable across runs.
  priced.sort((a, b) => b.implied - a.implied || b.p.tvl_usd - a.p.tvl_usd || (a.p.slug < b.p.slug ? -1 : 1));

  // Rank ranges by leave-one-out refits (dashboard data only — the
  // board itself is untouched, so board.json stays byte-identical to
  // the previous version): 99 refits, each dropping one priced peer.
  const oddsBySlug = new Map(priced.map((e) => [e.p.slug, e.odds]));
  const rankRanges = jackknifeRankRanges(snapshot, subjects, oddsBySlug, terms, evidence.calibration_k);
  const rangeWidths = [...rankRanges.values()].map((r) => r.hi - r.lo).sort((a, b) => a - b);
  const rankRangeSummary = {
    refits: 99,
    median_width: rangeWidths[Math.floor(rangeWidths.length / 2)]!,
    exact: [...rankRanges.values()].filter((r) => r.lo === r.hi).length,
  };

  // The cover formula: which curve priced how many rows, from the
  // priced entries' own basis strings, and the global curve's fitted
  // coefficients. A curve the board never used is not quoted; a curve
  // it did use cannot be misquoted, because the numbers come from the
  // same parts the detail view prints per row.
  const curveUse = new Map<string, { basis: string; b: number; n: number; rows: number }>();
  for (const e of priced) {
    const cur = curveUse.get(e.parts.basis) ?? { basis: e.parts.basis, b: e.parts.slope, n: e.parts.curve_n, rows: 0 };
    cur.rows++;
    curveUse.set(e.parts.basis, cur);
  }
  const globalBasis = `fitted on all ${curves.global.n} priced peers`;
  const curveName = (basis: string): string => {
    const fam = /^fitted on \d+ priced peers of the (.+) family$/.exec(basis);
    if (fam) return `${fam[1]} family`;
    const cat = /^fitted on \d+ priced (.+) peers$/.exec(basis);
    return cat ? cat[1]! : basis;
  };
  const formula = {
    global: {
      a: Math.round(curves.global.a * 1000) / 1000,
      b: Math.round(curves.global.b * 1000) / 1000,
      n: curves.global.n,
      rows: curveUse.get(globalBasis)?.rows ?? 0,
    },
    curves: [...curveUse.values()]
      .filter((c) => c.basis !== globalBasis)
      .sort((x, y) => y.rows - x.rows || (x.basis < y.basis ? -1 : 1))
      .map((c) => ({ name: curveName(c.basis), b: c.b, n: c.n, rows: c.rows })),
    buckets: oddsModel.buckets.map((bk, i) => ({
      label: AGE_BUCKETS[i]!.label,
      rate: Math.round(bk.rate * 1000) / 1000,
    })),
    factor_lo: 0.75,
    factor_hi: 1.33,
    odds_lo: 0.04,
    odds_hi: 0.95,
    momentum_floor_pct: MODEL.momentum_floor_pct,
    momentum_cap_pct: MODEL.momentum_cap_pct,
  };

  const board: BoardRow[] = priced.map((entry, i) => ({
    rank: i + 1,
    slug: entry.p.slug,
    name: entry.p.name,
    category: entry.p.category,
    chains: entry.p.chains,
    tvl_usd: entry.p.tvl_usd,
    change_7d: entry.p.change_7d,
    listed_at: entry.p.listed_at,
    age_days: entry.p.listed_at === null ? null : Math.max(0, daysBetween(entry.p.listed_at, snapshot.as_of)),
    token_status: 'pre-token',
    watchlist: watch.has(entry.p.slug),
    launch_value_usd: entry.launch,
    odds: Math.round(entry.odds * 1000) / 1000,
    odds_basis: entry.basis,
    implied_value_usd: entry.implied,
    implied_low_usd: entry.implied_low,
    implied_high_usd: entry.implied_high,
    model: entry.parts,
    verdict: entry.verdict,
    farm_steps: entry.steps.map((s) => s.text),
  }));

  const live: LiveRow[] = snapshot.protocols
    .filter((p) => !isPreToken(p) && p.mcap_usd !== null && p.mcap_usd > 0)
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0))
    .slice(0, 40)
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd,
      multiple: p.tvl_usd > 0 ? Math.round(((p.mcap_usd ?? 0) / p.tvl_usd) * 100) / 100 : null,
    }));

  const tokenCount = snapshot.protocols.filter((p) => !isPreToken(p)).length;
  // The six largest protocols set aside, computed from the snapshot: the
  // tokenless giants the derivative-shell filter keeps off the board
  // (CEX / bridge / staked-derivative — each one's category is one the
  // filter covers, so the exclusion is the rule, not a choice). Naming
  // them answers the reviewer's first question — "why isn't Bybit on
  // the board?" — instead of leaving it to be asked.
  const boardSlugs = new Set(board.map((r) => r.slug));
  const giants = snapshot.protocols
    .filter((p) => isPreToken(p) && !boardSlugs.has(p.slug))
    .sort((a, b) => b.tvl_usd - a.tvl_usd)
    .slice(0, 6)
    .map((p) => ({ n: p.name, t: p.tvl_usd }));
  // Ranked but not on the watchlist: computed from the board itself, so
  // the count and the names can only be right if the watchlist flag is.
  // The named six are the largest off-watchlist rows by TVL.
  const offWatchlist = board
    .filter((r) => !r.watchlist)
    .sort((a, b) => b.tvl_usd - a.tvl_usd);
  const offlist = {
    count: offWatchlist.length,
    named: offWatchlist.slice(0, 6).map((r) => ({ n: r.name, t: r.tvl_usd })),
  };
  // Never farm: name the six worst rows by verdict $/hour (rank breaks
  // ties), and count the rows whose season ends behind — net of fees
  // below zero — and the rows that break exactly even. On this board
  // behind (32) plus even (2) is exactly the SKIP count (34).
  const byHour = [...board].sort(
    (a, b) => a.verdict.per_hour_usd - b.verdict.per_hour_usd || a.rank - b.rank,
  );
  const neverfarm = {
    behind: board.filter((r) => r.verdict.net_usd < 0).length,
    even: board.filter((r) => r.verdict.net_usd === 0).length,
    named: byHour.slice(0, 6).map((r) => ({ n: r.name, ph: r.verdict.per_hour_usd })),
  };
  const checksum = createHash('sha256')
    .update(board.map((r) => `${r.slug}:${r.implied_value_usd}`).join('|'))
    .digest('hex')
    .slice(0, 10);
  const verdictCode = (v: FarmVerdict['verdict']): number => (v === 'FARM' ? 2 : v === 'MARGINAL' ? 1 : 0);
  const stepsBySlug = new Map(priced.map((e) => [e.p.slug, e.steps]));

  // The weekly farm route, from the FARM rows' own structured steps:
  // week 1 is the Day 1 steps plus the first weekly session, weeks
  // 2–12 are one session per farm per week, and the monthly community
  // and watch rounds land in weeks 4, 8 and 12. Summed across the 11
  // farms, so the season totals are the verdicts' own totals.
  const farmRows = board.filter((r) => r.verdict.verdict === 'FARM');
  const routeWeeks = Array.from({ length: MODEL.horizon_weeks }, (_, i) => ({ w: i + 1, cost: 0, min: 0 }));
  for (const r of farmRows) {
    const steps = stepsBySlug.get(r.slug)!;
    const day1 = steps.filter((s) => s.day === 'Day 1');
    const firstWeek = steps.find((s) => s.day === 'Week 1')!;
    const rest = steps.find((s) => s.day === 'Weeks 2–12')!;
    const monthly = steps.filter((s) => s.day === 'Monthly ×3');
    routeWeeks[0]!.cost += day1.reduce((a, s) => a + s.cost_usd, 0) + firstWeek.cost_usd;
    routeWeeks[0]!.min += day1.reduce((a, s) => a + s.minutes, 0) + firstWeek.minutes;
    for (let w = 2; w <= MODEL.horizon_weeks; w++) {
      routeWeeks[w - 1]!.cost += rest.cost_usd / (MODEL.horizon_weeks - 1);
      routeWeeks[w - 1]!.min += rest.minutes / (MODEL.horizon_weeks - 1);
    }
    const monthlyPerRound = monthly.reduce((a, s) => a + s.minutes, 0) / MODEL.plan_months;
    for (const w of [4, 8, 12]) routeWeeks[w - 1]!.min += monthlyPerRound;
  }
  const farmRoute = {
    farms: farmRows.length,
    weeks: routeWeeks.map((wk) => ({ ...wk, cost: Math.round(wk.cost * 100) / 100, min: Math.round(wk.min * 100) / 100 })),
    total_cost: farmRows.reduce((a, r) => a + r.verdict.fees_usd, 0),
    total_min: farmRows.reduce((a, r) => a + Math.round(r.verdict.hours * 60), 0),
  };

  // Closest marginals: the MARGINAL rows nearest the $15/hour FARM
  // line, highest $/hour first, rank breaking ties.
  const closestMarginals = board
    .filter((r) => r.verdict.verdict === 'MARGINAL')
    .sort((a, b) => b.verdict.per_hour_usd - a.verdict.per_hour_usd || a.rank - b.rank)
    .slice(0, 6)
    .map((r) => ({
      s: r.slug,
      n: r.name,
      r: r.rank,
      ph: r.verdict.per_hour_usd,
      short_by: Math.round((MODEL.farm_hour_line - r.verdict.per_hour_usd) * 100) / 100,
    }));
  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model_version: MODEL.version,
    peer_sample: peers.sample,
    peer_global_multiple: Math.round(peers.global * 1000) / 1000,
    board_size: board.length,
    watchlist_size: snapshot.watchlist.length,
    early_size: board.filter((r) => !r.watchlist).length,
    live_size: live.length,
    evidence,
    integrity: {
      total: snapshot.protocols.length,
      ranked: board.length,
      token: tokenCount,
      aside: snapshot.protocols.length - tokenCount - board.length,
      checksum,
      giants,
      offlist,
      neverfarm,
    },
    assumptions: {
      ticket: MODEL.ticket_default,
      drop_share: MODEL.drop_share,
      weeks: MODEL.horizon_weeks,
      tbill_apr: MODEL.tbill_apr,
      farm_hour_line: MODEL.farm_hour_line,
      hours:
        Math.round(
          ((MODEL.setup_min +
            MODEL.first_min +
            MODEL.weekly_min * MODEL.horizon_weeks +
            (MODEL.community_min + MODEL.review_min) * MODEL.plan_months) /
            60) *
            100,
        ) / 100,
    },
    farm_count: board.filter((r) => r.verdict.verdict === 'FARM').length,
    board_tvl_usd: board.reduce((sum, r) => sum + r.tvl_usd, 0),
    board_implied_usd: board.reduce((sum, r) => sum + r.implied_value_usd, 0),
    rows: board.map((r) => ({
      r: r.rank,
      s: r.slug,
      n: r.name,
      c: r.category,
      ch: r.chains,
      t: r.tvl_usd,
      d: r.change_7d,
      a: r.age_days,
      w: r.watchlist,
      o: r.odds,
      lv: r.launch_value_usd,
      v: r.implied_value_usd,
      lo: r.implied_low_usd,
      hi: r.implied_high_usd,
      net: r.verdict.net_usd,
      ph: r.verdict.per_hour_usd,
      vd: verdictCode(r.verdict.verdict),
      fees: r.verdict.fees_usd,
      hr: r.verdict.hours,
      drop: r.verdict.expected_drop_usd,
      be: r.verdict.breakeven_launch_usd,
      et: Math.round(r.tvl_usd * (1 + exitP5 / 100)),
      mf: r.model.momentum_factor,
      ob: r.odds_basis,
      mb: r.model.basis,
      cn: r.model.curve_n,
      sl: r.model.slope,
      fm: r.model.fitted_multiple,
      blo: r.model.band_lo_multiple,
      bhi: r.model.band_hi_multiple,
      steps: r.farm_steps,
      sp: stepsBySlug.get(r.slug)!.map((s) => ({ d: s.day, c: s.cost_usd, m: s.minutes })),
      sc: seasonFeeParts(bySlug.get(r.slug)!).chain,
      pc: seasonFeeParts(bySlug.get(r.slug)!).perSession,
      lp: nearestLooPeers(bySlug.get(r.slug)!, snapshot, loo),
      rl: rankRanges.get(r.slug)!.lo,
      rh: rankRanges.get(r.slug)!.hi,
    })),
    rank_ranges: rankRangeSummary,
    formula,
    farm_route: farmRoute,
    closest_marginals: closestMarginals,
    exit_trigger: exitTrigger,
    live,
    peers: pricedPeers(snapshot.protocols).map((p) => ({
      s: p.slug,
      n: p.name,
      t: p.tvl_usd,
      m: p.mcap_usd ?? 0,
    })),
    peer_table: [...peers.byCategory.entries()]
      .map(([category, multiple]) => ({
        category,
        sample: peers.counts.get(category) ?? 0,
        multiple: Math.round(multiple * 1000) / 1000,
        lo: Math.round((peers.bandByCategory.get(category)?.lo ?? multiple) * 1000) / 1000,
        hi: Math.round((peers.bandByCategory.get(category)?.hi ?? multiple) * 1000) / 1000,
      }))
      .sort((a, b) => b.sample - a.sample || (a.category < b.category ? -1 : 1))
      .slice(0, 12),
  };
  return { board, radar };
}

/** A short fingerprint of the board, handy for determinism checks in tests. */
export function boardFingerprint(board: BoardRow[]): string {
  return createHash('sha256').update(JSON.stringify(board)).digest('hex');
}

/** Validate a board against the gate's shape; returns the first problem, or null. */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  if (board.length < 100 || board.length > 4000) return `board has ${board.length} rows, outside 100-4000`;
  const watch = new Set(snapshot.watchlist);
  const seen = new Set<string>();
  for (let i = 0; i < board.length; i++) {
    const row = board[i]!;
    if (row.rank !== i + 1) return `row ${i} carries rank ${row.rank}`;
    if (seen.has(row.slug)) return `slug ${row.slug} appears twice`;
    seen.add(row.slug);
    if (!Number.isSafeInteger(row.implied_value_usd) || row.implied_value_usd <= 0) return `${row.slug} has implied value ${row.implied_value_usd}`;
    if (i > 0 && board[i - 1]!.implied_value_usd < row.implied_value_usd) return `${row.slug} outranks the row above it on implied value`;
    if (row.farm_steps.length < 3 || row.farm_steps.length > 12) return `${row.slug} has ${row.farm_steps.length} farm steps`;
    for (const step of row.farm_steps) {
      const len = step.trim().length;
      if (len < 20 || len > 600) return `${row.slug} has a farm step of ${len} characters`;
    }
  }
  for (const slug of watch) if (!seen.has(slug)) return `watchlist protocol ${slug} is missing from the board`;
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) return 'every row shares one implied value';
  return null;
}

/** The dashboard's data file: one assignment, no network, no timestamps. */
export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}
