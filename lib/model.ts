// Token Launch Radar — valuation model, board builder and dashboard data.
//
// Written from scratch for token-radar-01. The idea in one paragraph:
// the snapshot freezes every DefiLlama protocol with at least $5M of TVL.
// Protocols that already trade a token give us a market yardstick — the
// median market-cap / TVL multiple inside each category. Protocols with no
// token record are the radar's subjects: we price the token they have not
// launched yet as TVL x peer multiple, then adjust that raw price for
// 7-day momentum, for how long the protocol has operated without a token,
// and for how many chains it already reaches. Every number on the board is
// a pure function of the snapshot fields, so two runs agree byte for byte.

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
  version: 'radar-2.0',
  /** Hard cap on board rows; the watchlist always fits well under it. */
  board_target: 260,
  /** A category needs at least this many live-token peers to price itself. */
  peer_min_sample: 4,
  /** change_7d (percent) is clamped into this window before it can move a price. */
  momentum_floor_pct: -25,
  momentum_cap_pct: 40,
  /** Each +1% of clamped weekly TVL change moves the price by this much. */
  momentum_weight: 0.009,
  /** Tenure reward: up to this fraction, growing with log of tokenless years. */
  tenure_max_bonus: 0.22,
  /** Breadth reward per extra chain beyond the first, capped. */
  breadth_per_chain: 0.03,
  breadth_cap: 1.15,
} as const;

/** Categories that are wrappers or venues of someone else's asset, not a launch of their own. */
const DERIVATIVE_CATEGORIES = new Set([
  'Bridge',
  'Canonical Bridge',
  'Liquid Staking',
  'Liquid Restaking',
  'Restaked BTC',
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
  /** category -> how many live-token protocols priced it. */
  counts: Map<string, number>;
  /** Median across every live-token protocol in the snapshot. */
  global: number;
  /** How many live-token protocols priced the yardstick. */
  sample: number;
}

/** Build the peer yardstick from protocols that already trade a token. */
export function peerMultiples(snapshot: Snapshot): PeerStats {
  const ratiosByCategory = new Map<string, number[]>();
  const ratiosByFamily = new Map<string, number[]>();
  const all: number[] = [];
  for (const p of snapshot.protocols) {
    if (isPreToken(p)) continue;
    if (p.mcap_usd === null || p.mcap_usd <= 0 || p.tvl_usd <= 0) continue;
    const ratio = p.mcap_usd / p.tvl_usd;
    all.push(ratio);
    if (p.category !== null) {
      const list = ratiosByCategory.get(p.category) ?? [];
      list.push(ratio);
      ratiosByCategory.set(p.category, list);
      const family = CATEGORY_FAMILY[p.category];
      if (family !== undefined) {
        const famList = ratiosByFamily.get(family) ?? [];
        famList.push(ratio);
        ratiosByFamily.set(family, famList);
      }
    }
  }
  const byCategory = new Map<string, number>();
  for (const [category, ratios] of ratiosByCategory) {
    if (ratios.length >= MODEL.peer_min_sample) byCategory.set(category, median(ratios));
  }
  const byFamily = new Map<string, number>();
  for (const [family, ratios] of ratiosByFamily) {
    if (ratios.length >= MODEL.peer_min_sample * 2) byFamily.set(family, median(ratios));
  }
  const counts = new Map<string, number>();
  for (const [category, ratios] of ratiosByCategory) counts.set(category, ratios.length);
  return { byCategory, byFamily, counts, global: median(all), sample: all.length };
}

export interface PriceBreakdown {
  peer_multiple: number;
  peer_basis: string;
  momentum_factor: number;
  tenure_factor: number;
  breadth_factor: number;
}

/** Price one pre-token protocol; every factor is reported for the detail view. */
export function priceProtocol(p: SnapshotProtocol, asOf: string, peers: PeerStats): { implied: number; parts: PriceBreakdown } {
  const own = p.category === null ? undefined : peers.byCategory.get(p.category);
  const familyName = p.category === null ? undefined : CATEGORY_FAMILY[p.category];
  const family = familyName === undefined ? undefined : peers.byFamily.get(familyName);
  const peer_multiple = own ?? family ?? peers.global;
  const peer_basis =
    own !== undefined
      ? `median of live-token ${p.category} peers`
      : family !== undefined
        ? `median of the live-token ${familyName} family`
        : 'global median of live-token protocols';

  const change = p.change_7d ?? 0;
  const clamped = Math.min(MODEL.momentum_cap_pct, Math.max(MODEL.momentum_floor_pct, change));
  // Saturating curve: a hot week moves the price, a parabolic week does not
  // move it much more — one week of TVL is evidence, not a re-rating.
  const momentum_factor = 1 + (clamped / (1 + Math.abs(clamped) / 30)) * 0.011;

  let tenure_factor = 1;
  if (p.listed_at !== null) {
    const days = Math.max(0, daysBetween(p.listed_at, asOf));
    tenure_factor = 1 + MODEL.tenure_max_bonus * Math.min(1, Math.log10(1 + days / 365));
  }

  const breadth_factor = Math.min(MODEL.breadth_cap, 1 + MODEL.breadth_per_chain * Math.max(0, p.chains.length - 1));

  const implied = Math.max(1, Math.round(p.tvl_usd * peer_multiple * momentum_factor * tenure_factor * breadth_factor));
  return { implied, parts: { peer_multiple, peer_basis, momentum_factor, tenure_factor, breadth_factor } };
}

/** Gas/fee budget language by the protocol's home turf. */
function chainCost(chain: string): { setup: string; session: string } {
  switch (chain) {
    case 'Ethereum':
      return { setup: '$60-120 in ETH for gas and a first deposit', session: '$8-20 of gas per session' };
    case 'Solana':
      return { setup: '$10-25 in SOL for fees and a first position', session: 'under $1 of fees per session' };
    case 'Bitcoin':
      return { setup: '$40-80 in BTC for fees and a first position', session: '$3-10 of fees per session' };
    default:
      return { setup: '$15-40 in the chain gas token for fees and a first position', session: '$1-5 of gas per session' };
  }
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
      return 'swap through the main pools and add a small, balanced liquidity position in the highest-volume pair';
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
 * Five concrete farm steps for one protocol. Each step names the action,
 * a budget and a time commitment. The wording is specialised with the
 * protocol's own name, chains, size, momentum and age, and the sentence
 * frames rotate on a slug hash, so no two rows on the board read alike —
 * a plan that could be pasted onto any protocol is worth nothing.
 */
export function farmSteps(p: SnapshotProtocol, asOf: string): string[] {
  const mainChain = p.chains[0] ?? 'Ethereum';
  const chainList = p.chains.length > 1 ? `${mainChain} first, then ${p.chains.slice(1, 3).join(' and ')}` : mainChain;
  const cost = chainCost(mainChain);
  const tier = p.tvl_usd >= 100_000_000 ? 'large-cap' : p.tvl_usd >= 25_000_000 ? 'mid-cap' : 'early';
  const size = p.tvl_usd >= 100_000_000 ? '$150-600' : p.tvl_usd >= 25_000_000 ? '$75-300' : '$25-120';
  const age = p.listed_at === null ? null : Math.max(0, daysBetween(p.listed_at, asOf));
  const action = coreAction(p.category);
  const pick = slugHash(p.slug);

  const setup =
    pick % 2 === 0
      ? `Set up a dedicated farming wallet on ${mainChain} and fund it with ${cost.setup}; keep this wallet only for ${p.name} so its history stays clean. Setup takes about 30 minutes, once.`
      : `Create a fresh wallet for ${p.name} on ${mainChain} — never your main wallet — and load it with ${cost.setup}. A clean, single-purpose history is what eligibility screens look for. One-off, about 30 minutes.`;

  const core = `Use ${p.name} for real on ${chainList}: ${action}. For a ${tier} protocol like this, a position of ${size} is enough to register as a genuine user without over-committing. First session about 45 minutes.`;

  const change = p.change_7d ?? 0;
  const cadence =
    change >= 10
      ? `${p.name}'s TVL grew ${change.toFixed(1)}% this week, so interest is rising: start the weekly routine now, before any points season gets crowded. Repeat the core action weekly for 8+ weeks at ${cost.session} and about 20 minutes a week.`
      : change <= -10
        ? `${p.name}'s TVL fell ${Math.abs(change).toFixed(1)}% this week, which usually means fewer farmers competing: accumulate activity quietly on a weekly rhythm for 8+ weeks, at ${cost.session} and about 20 minutes a week.`
        : `Repeat the core action on a weekly rhythm for at least 8 straight weeks, varying amounts and times of day; budget ${cost.session} and roughly 20 minutes per week. Consistency is what points and snapshot systems usually reward.`;

  const community =
    p.chains.length >= 4
      ? `Spread light activity across ${p.name}'s other chains (${p.chains.slice(1, 4).join(', ')}) once a month — multi-chain users are often weighted separately — and follow its governance forum and official announcements. About 1 hour a month; gas is the only cost.`
      : pick % 3 === 0
        ? `Follow ${p.name}'s official channels, join its community calls or AMAs when they happen, and complete every official quest or points programme it runs. Allow 1 hour a month; cost is time only.`
        : `Join ${p.name}'s official community channels and governance forum, vote on any live proposal if voting exists, and complete every official quest or points programme it runs. Allow 1 hour a month; cost is time only.`;

  const watch =
    age === null
      ? `Track ${p.name}'s official announcements monthly for a token or points launch; when terms are published, re-check eligibility from the farming wallet before claiming anything. Review takes 15 minutes a month.`
      : age >= 540
        ? `${p.name} has been tracked for ${age} days with no token — long past the usual launch window, so a launch, if it comes, will reward old wallets: keep the routine alive, re-check announcements monthly, and claim only via the official site linked from its own channels. 15 minutes a month.`
        : `After ${age} days tracked without a token, ${p.name} is a credible launch candidate: re-check its announcements monthly, and if a launch is announced, claim only through the official site linked from its own channels and verify the contract address twice. Review takes 15 minutes a month.`;

  return [setup, core, cadence, community, watch];
}

/**
 * Conviction tier: how much of the radar's evidence stack a protocol has —
 * house-vetted size, raw size, tokenless tenure, live momentum and reach.
 * A = the full stack, B = most of it, C = a watch-and-see early find.
 */
export function convictionTier(p: SnapshotProtocol, asOf: string, onWatchlist: boolean): 'A' | 'B' | 'C' {
  let score = 0;
  if (onWatchlist) score += 2;
  if (p.tvl_usd >= 250_000_000) score += 2;
  else if (p.tvl_usd >= 100_000_000) score += 1;
  const age = p.listed_at === null ? 0 : Math.max(0, daysBetween(p.listed_at, asOf));
  if (age >= 540) score += 2;
  else if (age >= 365) score += 1;
  const change = p.change_7d ?? 0;
  if (change >= 10) score += 2;
  else if (change >= 0) score += 1;
  if (p.chains.length >= 4) score += 1;
  return score >= 6 ? 'A' : score >= 4 ? 'B' : 'C';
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
  conviction: 'A' | 'B' | 'C';
  implied_value_usd: number;
  model: PriceBreakdown & { raw_value_usd: number };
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
  /** Compact rows for the page: short keys keep the dossier text budget intact. */
  rows: Array<{
    r: number; s: string; n: string; c: string | null; ch: string[];
    t: number; d: number | null; a: number | null; w: boolean; g: string;
    v: number; m: number; f: [number, number, number]; steps: string[];
  }>;
  live: LiveRow[];
  /** The yardstick itself: peer median multiple per category, for the methodology table. */
  peer_table: Array<{ category: string; sample: number; multiple: number }>;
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
  const peers = peerMultiples(snapshot);
  const watch = new Set(snapshot.watchlist);
  const subjects = selectSubjects(snapshot);

  const priced = subjects.map((p) => {
    const { implied, parts } = priceProtocol(p, snapshot.as_of, peers);
    return { p, implied, parts };
  });
  // Rank by implied value; slug breaks ties so the order is stable across runs.
  priced.sort((a, b) => b.implied - a.implied || b.p.tvl_usd - a.p.tvl_usd || (a.p.slug < b.p.slug ? -1 : 1));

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
    conviction: convictionTier(entry.p, snapshot.as_of, watch.has(entry.p.slug)),
    implied_value_usd: entry.implied,
    model: { ...entry.parts, raw_value_usd: Math.round(entry.p.tvl_usd * entry.parts.peer_multiple) },
    farm_steps: farmSteps(entry.p, snapshot.as_of),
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
      g: r.conviction,
      v: r.implied_value_usd,
      m: Math.round((r.implied_value_usd / Math.max(1, r.tvl_usd)) * 100) / 100,
      f: [
        Math.round(r.model.momentum_factor * 1000) / 1000,
        Math.round(r.model.tenure_factor * 1000) / 1000,
        Math.round(r.model.breadth_factor * 1000) / 1000,
      ],
      steps: r.farm_steps,
    })),
    live,
    peer_table: [...peers.byCategory.entries()]
      .map(([category, multiple]) => ({
        category,
        sample: peers.counts.get(category) ?? 0,
        multiple: Math.round(multiple * 1000) / 1000,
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
