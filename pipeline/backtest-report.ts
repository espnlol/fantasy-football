/**
 * Scores a backtest.ts output file: how far off the projections were, whether the matchup
 * adjustment actually helped versus the player's own recent average alone, and how a few
 * candidate parameter changes would have done on the same games. Pure arithmetic over the stored
 * rows — no data fetching — so variants are cheap to compare.
 *
 * Usage: npx tsx pipeline/backtest-report.ts <backtest.jsonl> [--json out.json]
 */
import fs from 'node:fs';

type Pos = 'WR' | 'RB' | 'QB' | 'TE';
interface Comp { kind: string; pct: number; weight: number; n: number | null }
interface Proj { stat: string; baseline: number; midBaseline: number; mid: number; low: number; high: number; spread: number }
interface Row {
  week: number;
  name: string;
  pos: Pos;
  team: string;
  opp: string;
  division: boolean;
  score: number;
  components: Comp[];
  ownCareerVsOpp: { games: number; avgPpr: number };
  projections: Proj[];
  prior: Record<string, number>[];
  actual: Record<string, number>;
}

const STATS: Record<Pos, string[]> = {
  WR: ['receptions', 'recYards', 'recTd'],
  TE: ['receptions', 'recYards', 'recTd'],
  RB: ['carries', 'rushYards', 'recYards', 'totalTd'],
  QB: ['attempts', 'passYards', 'passTd', 'interceptions'],
};
const YARD_STATS = new Set(['recYards', 'rushYards', 'passYards']);

/** "Relevant" = a player someone would actually bet or start, so backups' near-zero lines don't
 * flatter the error numbers. */
function relevant(r: Row): boolean {
  const base = (s: string) => r.projections.find((p) => p.stat === s)?.midBaseline ?? 0;
  if (r.pos === 'QB') return base('attempts') >= 20;
  if (r.pos === 'RB') return base('carries') >= 8 || base('recYards') >= 25;
  return base('recYards') >= 30;
}

function recentAvg(prior: Record<string, number>[], stat: string, halfLife: number): number {
  const ordered = [...prior].sort((a, b) => a.week - b.week);
  const n = ordered.length;
  let ws = 0;
  let tw = 0;
  ordered.forEach((g, i) => {
    const w = Number.isFinite(halfLife) ? Math.pow(0.5, (n - 1 - i) / halfLife) : 1;
    ws += (g[stat] ?? 0) * w;
    tw += w;
  });
  return tw > 0 ? ws / tw : 0;
}

interface Variant {
  name?: string;
  halfLife?: number;
  /** Multiplier slope: mid = base * (1 + slope * (score-50)/50). Live model = 0.3. */
  slope?: number;
  /** Weight override per component kind (missing = keep live weight). 0 drops it. */
  weights?: Record<string, number>;
  /** Re-score the "player vs this opponent — career" component relative to the player's OWN
   * average instead of a fixed PPR line, shrunk by sample size. */
  ownCareerRelative?: boolean;
  spread?: number;
  /** Per-position overrides (the recommended package below). */
  slopeByPos?: Partial<Record<Pos, number>>;
  oppThisWeightByPos?: Partial<Record<Pos, number>>;
  /** Baseline per position: half-life (Infinity = flat season average) and how far to pull it
   * toward the average baseline of the position's other regulars that week (0-1). */
  baseByPos?: Partial<Record<Pos, { halfLife: number; pull: number }>>;
}

/** Same-week, same-position average baseline among the scored rows — the "league average
 * regular" a pulled baseline regresses toward. Only uses each player's PRIOR games. */
let peerRows: Row[] = [];
const peerMeanCache = new Map<string, number>();
function peerMean(r: Row, stat: string, halfLife: number): number {
  const key = `${r.week}|${r.pos}|${stat}|${halfLife}`;
  if (!peerMeanCache.has(key)) {
    const peers = peerRows.filter((q) => q.week === r.week && q.pos === r.pos);
    peerMeanCache.set(key, peers.reduce((s, q) => s + recentAvg(q.prior, stat, halfLife), 0) / Math.max(1, peers.length));
  }
  return peerMeanCache.get(key)!;
}

function variantScore(r: Row, v: Variant): number {
  let comps = r.components.map((c) => ({ ...c }));
  if (v.ownCareerRelative) {
    const own = comps.find((c) => c.kind === 'ownCareer');
    if (own && r.ownCareerVsOpp.games > 0) {
      const myAvg = recentAvg(r.prior, 'ppr', Infinity);
      const k = r.pos === 'QB' ? 2.5 : 4;
      const g = r.ownCareerVsOpp.games;
      own.pct = Math.max(0, Math.min(100, 50 + (r.ownCareerVsOpp.avgPpr - myAvg) * k * (g / (g + 3))));
    }
  }
  if (v.oppThisWeightByPos?.[r.pos] != null) {
    comps = comps.map((c) => (c.kind === 'oppThis' ? { ...c, weight: v.oppThisWeightByPos![r.pos]! } : c));
  }
  if (v.weights) {
    comps = comps.map((c) => (c.kind in v.weights! ? { ...c, weight: v.weights![c.kind] } : c));
    // Division-game bump on ownCareer (x3 instead of x2) scales with the override.
    if (v.weights.ownCareer != null && r.division) {
      comps = comps.map((c) => (c.kind === 'ownCareer' ? { ...c, weight: v.weights!.ownCareer * 1.5 } : c));
    }
  }
  const tw = comps.reduce((s, c) => s + c.weight, 0);
  return tw > 0 ? comps.reduce((s, c) => s + c.pct * c.weight, 0) / tw : 50;
}

interface Pred { base: number; mid: number; low: number; high: number }
function predict(r: Row, stat: string, v: Variant): Pred {
  const bcfg = v.baseByPos?.[r.pos];
  const hl = bcfg?.halfLife ?? v.halfLife ?? 4;
  const own = recentAvg(r.prior, stat, hl);
  const base = bcfg && bcfg.pull > 0 ? own * (1 - bcfg.pull) + peerMean(r, stat, hl) * bcfg.pull : own;
  const score = variantScore(r, v);
  const slope = v.slopeByPos?.[r.pos] ?? v.slope ?? 0.3;
  const x = (score - 50) / 50;
  const mid = base * Math.max(0.5, 1 + slope * (stat === 'interceptions' ? -x : x));
  const s = v.spread ?? 0.05;
  return { base, mid, low: Math.max(0, mid * (1 - s)), high: mid * (1 + s) };
}

interface Agg { n: number; absErr: number; absErrBase: number; signed: number; hits: number; absPct: number[] }
function newAgg(): Agg {
  return { n: 0, absErr: 0, absErrBase: 0, signed: 0, hits: 0, absPct: [] };
}
function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

function scoreVariant(rows: Row[], v: Variant) {
  const byKey = new Map<string, Agg>();
  for (const r of rows) {
    for (const stat of STATS[r.pos]) {
      const key = `${r.pos} ${stat}`;
      const a = byKey.get(key) ?? newAgg();
      const p = predict(r, stat, v);
      const act = r.actual[stat] ?? 0;
      a.n++;
      a.absErr += Math.abs(p.mid - act);
      a.absErrBase += Math.abs(p.base - act);
      a.signed += p.mid - act;
      if (act >= Math.floor(p.low) && act <= Math.ceil(p.high)) a.hits++;
      if (p.mid > 0) a.absPct.push(Math.abs(act - p.mid) / p.mid);
      byKey.set(key, a);
    }
  }
  return byKey;
}

/** Does a higher matchup score actually come with outperforming one's own baseline? Weighted
 * least-squares slope of (actual - base) on base * x, x = (score-50)/50 — directly comparable to
 * the live model's 0.3 — plus the plain correlation for a sense of strength. */
function fitSlope(rows: Row[], stat: string, scoreOf: (r: Row) => number) {
  let sxy = 0;
  let sxx = 0;
  const xs: number[] = [];
  const ys: number[] = [];
  for (const r of rows) {
    if (!STATS[r.pos].includes(stat)) continue;
    const base = recentAvg(r.prior, stat, 4);
    if (base <= 0) continue;
    const x = (scoreOf(r) - 50) / 50;
    const y = (r.actual[stat] ?? 0) - base;
    sxy += base * x * y;
    sxx += base * base * x * x;
    xs.push(x);
    ys.push(y / base);
  }
  const n = xs.length;
  const mx = xs.reduce((s, v) => s + v, 0) / n;
  const my = ys.reduce((s, v) => s + v, 0) / n;
  let cov = 0;
  let vx = 0;
  let vy = 0;
  for (let i = 0; i < n; i++) {
    cov += (xs[i] - mx) * (ys[i] - my);
    vx += (xs[i] - mx) ** 2;
    vy += (ys[i] - my) ** 2;
  }
  return { n, slope: sxx > 0 ? sxy / sxx : 0, corr: vx > 0 && vy > 0 ? cov / Math.sqrt(vx * vy) : 0 };
}

/** Per-component check: does this one factor, on its own, line up with beating the baseline in
 * the main yardage stat? Positive corr = points the right way. */
function componentSignal(rows: Row[]) {
  const mainStat: Record<Pos, string> = { WR: 'recYards', TE: 'recYards', RB: 'rushYards', QB: 'passYards' };
  const byKind = new Map<string, { xs: number[]; ys: number[] }>();
  for (const r of rows) {
    const stat = mainStat[r.pos];
    const base = recentAvg(r.prior, stat, 4);
    if (base <= 0) continue;
    const y = (r.actual[stat] ?? 0) / base - 1;
    for (const c of r.components) {
      if (c.kind === 'injury') continue;
      const k = `${c.kind}`;
      const e = byKind.get(k) ?? { xs: [], ys: [] };
      e.xs.push((c.pct - 50) / 50);
      e.ys.push(Math.max(-1, Math.min(2, y)));
      byKind.set(k, e);
    }
  }
  const out: Record<string, { n: number; corr: number }> = {};
  for (const [k, { xs, ys }] of byKind) {
    const n = xs.length;
    const mx = xs.reduce((s, v) => s + v, 0) / n;
    const my = ys.reduce((s, v) => s + v, 0) / n;
    let cov = 0;
    let vx = 0;
    let vy = 0;
    for (let i = 0; i < n; i++) {
      cov += (xs[i] - mx) * (ys[i] - my);
      vx += (xs[i] - mx) ** 2;
      vy += (ys[i] - my) ** 2;
    }
    out[k] = { n, corr: vx > 0 && vy > 0 ? Math.round((cov / Math.sqrt(vx * vy)) * 1000) / 1000 : 0 };
  }
  return out;
}

/** The weight-change package suggested from this backtest — see the report's out-of-sample check. */
const RECOMMENDED: Variant = {
  name: 'RECOMMENDED package',
  weights: { ownCareer: 0, oline: 0, qbCareer: 0, oppLast: 3 },
  oppThisWeightByPos: { WR: 2, TE: 2, QB: 1, RB: 3 },
  slopeByPos: { WR: 0.2, TE: 0.2, RB: 0.2, QB: 0.1 },
  baseByPos: {
    WR: { halfLife: Infinity, pull: 0.2 },
    TE: { halfLife: Infinity, pull: 0 },
    RB: { halfLife: 4, pull: 0 },
    QB: { halfLife: 4, pull: 0.25 },
  },
};

function fmt(n: number, d = 1): string {
  return (Math.round(n * 10 ** d) / 10 ** d).toFixed(d);
}

function main(): void {
  const file = process.argv[2];
  const all: Row[] = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const rows = all.filter(relevant);
  peerRows = rows;
  console.log(`${all.length} player-games in file; ${rows.length} "relevant" (starters/regular contributors) scored below.\n`);

  const variants: Variant[] = [
    { name: 'LIVE model (half-life 4, slope 0.3, current weights)' },
    { name: 'No matchup adjustment (own recent avg only)', slope: 0 },
    { name: 'Half-life 6 games', halfLife: 6 },
    { name: 'Half-life 8 games', halfLife: 8 },
    { name: 'Flat season average (no recency)', halfLife: Infinity },
    { name: 'Career-vs-opp scored vs own average', ownCareerRelative: true },
    { name: 'Drop QB-vs-opp career (WR/RB/TE)', weights: { qbCareer: 0 } },
    { name: 'Career-vs-opp relative + drop QB-career', ownCareerRelative: true, weights: { qbCareer: 0 } },
    { name: 'Slope halved (0.15)', slope: 0.15 },
    RECOMMENDED,
  ];

  const results: Record<string, Record<string, { n: number; mae: number; maeBase: number; bias: number; hit: number; medAbsPct: number }>> = {};
  for (const v of variants) {
    const agg = scoreVariant(rows, v);
    results[v.name!] = {};
    for (const [k, a] of agg) {
      results[v.name!][k] = {
        n: a.n,
        mae: a.absErr / a.n,
        maeBase: a.absErrBase / a.n,
        bias: a.signed / a.n,
        hit: a.hits / a.n,
        medAbsPct: median(a.absPct),
      };
    }
  }

  const keys = Object.keys(results[variants[0].name!]).sort();
  console.log('=== LIVE model, per stat ===');
  console.log('stat'.padEnd(20), 'n'.padStart(5), 'avg miss'.padStart(9), 'bias'.padStart(7), 'in range'.padStart(9), 'typical miss %'.padStart(15));
  for (const k of keys) {
    const r = results[variants[0].name!][k];
    console.log(
      k.padEnd(20),
      String(r.n).padStart(5),
      fmt(r.mae, YARD_STATS.has(k.split(' ')[1]) ? 1 : 2).padStart(9),
      fmt(r.bias, 2).padStart(7),
      `${fmt(r.hit * 100, 0)}%`.padStart(9),
      `${fmt(r.medAbsPct * 100, 0)}%`.padStart(15),
    );
  }

  console.log('\n=== Variants: average miss per stat (lower = better), LIVE first ===');
  const header = ['stat'.padEnd(18), ...variants.map((_, i) => `V${i}`.padStart(7))].join('');
  console.log(header);
  for (const k of keys) {
    console.log([k.padEnd(18), ...variants.map((v) => fmt(results[v.name!][k].mae, 2).padStart(7))].join(''));
  }
  variants.forEach((v, i) => console.log(`  V${i} = ${v.name}`));

  console.log('\n=== Does the matchup score predict beating the baseline? ===');
  console.log('(fitted slope comparable to the live 0.3; corr = strength, 0 = no signal)');
  for (const stat of ['recYards', 'receptions', 'rushYards', 'carries', 'passYards', 'attempts', 'recTd', 'totalTd', 'passTd']) {
    const f = fitSlope(rows, stat, (r) => r.score);
    const f2 = fitSlope(rows, stat, (r) => variantScore(r, { ownCareerRelative: true, weights: { qbCareer: 0 } }));
    console.log(`${stat.padEnd(12)} n=${String(f.n).padStart(4)}  live: slope ${fmt(f.slope, 3).padStart(6)} corr ${fmt(f.corr, 3).padStart(6)}   reworked: slope ${fmt(f2.slope, 3).padStart(6)} corr ${fmt(f2.corr, 3).padStart(6)}`);
  }

  console.log('\n=== Each factor on its own vs beating the main yardage baseline (corr) ===');
  const sig = componentSignal(rows);
  for (const [k, v] of Object.entries(sig).sort((a, b) => b[1].corr - a[1].corr)) console.log(`${k.padEnd(12)} n=${String(v.n).padStart(4)} corr ${fmt(v.corr, 3)}`);

  // Range width needed for honest coverage.
  console.log('\n=== Range width vs how often the real number lands inside (LIVE mid) ===');
  for (const s of [0.05, 0.1, 0.2, 0.3, 0.4]) {
    const agg = scoreVariant(rows, { spread: s });
    const parts = keys.filter((k) => YARD_STATS.has(k.split(' ')[1]) || /receptions|carries|attempts/.test(k)).map((k) => {
      const a = agg.get(k)!;
      return `${k} ${fmt((a.hits / a.n) * 100, 0)}%`;
    });
    console.log(`+/-${fmt(s * 100, 0)}%: ${parts.join(' | ')}`);
  }

  // Bias by player quality: does the model systematically over-project stars?
  console.log('\n=== Bias by baseline tier (main yardage stat): mid - actual ===');
  const mainStat: Record<Pos, string> = { WR: 'recYards', TE: 'recYards', RB: 'rushYards', QB: 'passYards' };
  for (const pos of ['WR', 'TE', 'RB', 'QB'] as Pos[]) {
    const prs = rows.filter((r) => r.pos === pos).map((r) => {
      const stat = mainStat[pos];
      const live = predict(r, stat, {});
      const alt = predict(r, stat, { ownCareerRelative: true, weights: { qbCareer: 0 } });
      return { base: live.base, liveErr: live.mid - (r.actual[stat] ?? 0), altErr: alt.mid - (r.actual[stat] ?? 0), score: r.score };
    }).sort((a, b) => a.base - b.base);
    const third = Math.ceil(prs.length / 3);
    const tiers = [prs.slice(0, third), prs.slice(third, 2 * third), prs.slice(2 * third)];
    const line = tiers.map((t, i) => {
      const avg = (f: (x: typeof t[0]) => number) => t.reduce((s, x) => s + f(x), 0) / t.length;
      return `${['low', 'mid', 'top'][i]} (base ~${fmt(avg((x) => x.base), 0)}, avg score ${fmt(avg((x) => x.score), 0)}): live ${fmt(avg((x) => x.liveErr), 1)}, reworked ${fmt(avg((x) => x.altErr), 1)}`;
    });
    console.log(`${pos}: ${line.join(' | ')}`);
  }

  console.log('\n=== Out-of-sample: LIVE vs RECOMMENDED, average miss (weeks 4-8 | weeks 9-13) ===');
  const halves = [rows.filter((r) => r.week <= 8), rows.filter((r) => r.week >= 9)];
  const halfAggs = halves.map((h) => [scoreVariant(h, variants[0]), scoreVariant(h, RECOMMENDED)]);
  for (const k of keys) {
    const cells = halfAggs.map(([live, rec]) => {
      const a = live.get(k)!;
      const b = rec.get(k)!;
      return `${fmt(a.absErr / a.n, 2)} -> ${fmt(b.absErr / b.n, 2)} (${fmt((b.absErr / a.absErr - 1) * 100, 1)}%)`;
    });
    console.log(`${k.padEnd(18)} ${cells.join('  |  ')}`);
  }

  console.log('\n=== Typical game vs average (why a mean projection over-reads overs) ===');
  for (const pos of ['WR', 'TE', 'RB', 'QB'] as Pos[]) {
    const stat = mainStat[pos];
    const ratios = rows.filter((r) => r.pos === pos).map((r) => (r.actual[stat] ?? 0) / Math.max(1, recentAvg(r.prior, stat, 4)));
    const over = ratios.filter((x) => x > 1).length / ratios.length;
    console.log(`${pos} ${stat}: beat own recent average ${fmt(over * 100, 0)}% of the time; median game = ${fmt(median(ratios) * 100, 0)}% of the average`);
  }

  const jsonIdx = process.argv.indexOf('--json');
  if (jsonIdx > 0) fs.writeFileSync(process.argv[jsonIdx + 1], JSON.stringify({ variants: variants.map((v) => v.name), results }, null, 1));
}

main();
