/**
 * How accurate each projected stat has been on games already played, and which stats move
 * together — for the page's accuracy badges and the parlay bar's "do these legs go together"
 * notes. Reads a backtest.ts output (live model variant), writes accuracy.json.
 *
 * - Per position x stat: the median miss of the "typical game" number (half of games landed
 *   closer than this), as a share of the typical number, a grade from that, and how often the
 *   real result topped the number.
 * - Anytime TD: what share actually scored, per band of the projected chance.
 * - Pairs (same player, teammates, opponents in the same game): how often one leg "hit" (beat
 *   its typical number; for Anytime TD, scored) given the other hit, vs. its usual rate.
 * - ratioQ: percentiles (0..100) of actual / typical number per position x stat — the page turns
 *   a leg's line into a chance to go over (line / player's typical, looked up here). Checked out of
 *   sample (fit weeks 4-8, scored 9-13): legs it put at 30-40% hit 35%, at 70-80% hit 75%.
 *
 * Usage: npx tsx pipeline/backtest-accuracy.ts <backtest.jsonl> <out.json> [variant]
 */
import fs from 'node:fs';
import { MODEL } from './matchup/model';

type Pos = 'WR' | 'RB' | 'QB' | 'TE';
interface Row {
  week: number;
  gsisId: string;
  pos: Pos;
  team: string;
  opp: string;
  regular: boolean;
  variants: Record<string, { mid: Record<string, number>; typical: Record<string, number> }>;
  tdChance: Record<string, number | null>;
  actual: Record<string, number>;
}

const STATS: Record<Pos, string[]> = {
  QB: ['attempts', 'completions', 'passYards', 'rushYards', 'passRushYards', 'longestPass', 'passTd', 'interceptions'],
  RB: ['carries', 'rushYards', 'receptions', 'recYards', 'rushRecYards', 'longestRush', 'totalTd', 'anytimeTd'],
  WR: ['receptions', 'recYards', 'longestRec', 'recTd', 'anytimeTd'],
  TE: ['receptions', 'recYards', 'longestRec', 'recTd', 'anytimeTd'],
};
/** Count stats with tiny per-game numbers (TDs, INTs): mostly 0 or 1, so always graded low and
 * shown without a +/- band. */
const SMALL_COUNTS = new Set(['passTd', 'interceptions', 'recTd', 'totalTd']);

const median = (xs: number[]) => {
  const v = [...xs].sort((a, b) => a - b);
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
};
const r1 = (x: number) => Math.round(x * 10) / 10;
const r3 = (x: number) => Math.round(x * 1000) / 1000;

function main(): void {
  const [inPath, outPath, variantArg] = process.argv.slice(2);
  if (!inPath || !outPath) throw new Error('usage: backtest-accuracy.ts <backtest.jsonl> <out.json> [variant]');
  const V = variantArg ?? MODEL.name;
  const rows: Row[] = fs.readFileSync(inPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r: Row) => r.regular && r.variants[V]);
  if (!rows.length) throw new Error(`no rows for variant ${V}`);
  const weeks = rows.map((r) => r.week);

  const tdScored = (r: Row) => (r.pos === 'RB' ? (r.actual.totalTd ?? 0) : (r.actual.recTd ?? 0)) >= 1;
  /** Did this leg "hit": beat its typical number (mid where there's none) — or, for Anytime TD, score. */
  const hit = (r: Row, stat: string): boolean | null => {
    if (stat === 'anytimeTd') return r.tdChance?.blend == null ? null : tdScored(r);
    const v = r.variants[V];
    const line = v.typical[stat] ?? v.mid[stat];
    if (line == null) return null;
    return (r.actual[stat] ?? 0) > line;
  };

  // ---- per-stat accuracy ----
  const stats: Record<string, unknown> = {};
  for (const pos of Object.keys(STATS) as Pos[]) {
    for (const stat of STATS[pos]) {
      if (stat === 'anytimeTd') continue;
      const set = rows.filter((r) => r.pos === pos && r.variants[V].mid[stat] != null);
      if (set.length < 30) continue;
      const pred = set.map((r) => r.variants[V].typical[stat] ?? r.variants[V].mid[stat]);
      const act = set.map((r) => r.actual[stat] ?? 0);
      const miss = median(pred.map((p, i) => Math.abs(p - act[i])));
      const meanPred = pred.reduce((a, b) => a + b, 0) / pred.length;
      const ratios = pred.map((p, i) => (p > 0 ? act[i] / p : null)).filter((x): x is number => x != null).sort((a, b) => a - b);
      const ratioQ = SMALL_COUNTS.has(stat) || ratios.length < 30 ? null : Array.from({ length: 101 }, (_, k) => r3(ratios[Math.round((k / 100) * (ratios.length - 1))]));
      const rel = meanPred > 0 ? miss / meanPred : 1;
      const count = SMALL_COUNTS.has(stat);
      const grade = count ? 'low' : rel <= 0.25 ? 'high' : rel <= 0.4 ? 'medium' : 'low';
      stats[`${pos}|${stat}`] = {
        n: set.length,
        count,
        medianMiss: r1(miss),
        relMiss: r3(rel),
        grade,
        overRate: r3(act.filter((a, i) => a > pred[i]).length / set.length),
        ratioQ,
      };
    }
  }

  // ---- Anytime TD calibration ----
  const bands: [number, number][] = [[0, 15], [15, 25], [25, 35], [35, 45], [45, 101]];
  const anytimeTd: Record<string, unknown[]> = {};
  for (const pos of ['WR', 'TE', 'RB'] as Pos[]) {
    anytimeTd[pos] = bands.map(([lo, hi]) => {
      const set = rows.filter((r) => r.pos === pos && r.tdChance?.blend != null && r.tdChance.blend! >= lo && r.tdChance.blend! < hi);
      return {
        lo,
        hi: Math.min(hi, 100),
        n: set.length,
        said: set.length ? r1(set.reduce((a, r) => a + r.tdChance.blend!, 0) / set.length) : null,
        scored: set.length ? r1((set.filter(tdScored).length / set.length) * 100) : null,
      };
    });
  }

  // ---- pairs ----
  type Acc = { n: number; a: number; b: number; ab: number };
  const pairs = new Map<string, Acc>();
  const add = (rel: string, ra: Row, sa: string, rb: Row, sb: string) => {
    const ha = hit(ra, sa);
    const hb = hit(rb, sb);
    if (ha == null || hb == null) return;
    // Canonical order so A|B and B|A share a cell (same-position pairs: both orders count once each way).
    let [pa, ka, xa, pb, kb, xb] = [ra.pos, sa, ha, rb.pos, sb, hb];
    if (`${pb}:${kb}` < `${pa}:${ka}`) [pa, ka, xa, pb, kb, xb] = [pb, kb, xb, pa, ka, xa];
    const key = `${rel}|${pa}:${ka}|${pb}:${kb}`;
    const e = pairs.get(key) ?? { n: 0, a: 0, b: 0, ab: 0 };
    e.n++;
    if (xa) e.a++;
    if (xb) e.b++;
    if (xa && xb) e.ab++;
    pairs.set(key, e);
  };
  const byGame = new Map<string, Row[]>();
  for (const r of rows) {
    const k = `${r.week}|${[r.team, r.opp].sort().join('-')}`;
    (byGame.get(k) ?? byGame.set(k, []).get(k)!).push(r);
  }
  for (const r of rows) {
    const s = STATS[r.pos];
    for (let i = 0; i < s.length; i++) for (let j = i + 1; j < s.length; j++) add('player', r, s[i], r, s[j]);
  }
  for (const game of byGame.values()) {
    for (let i = 0; i < game.length; i++) {
      for (let j = i + 1; j < game.length; j++) {
        const [a, b] = [game[i], game[j]];
        const rel = a.team === b.team ? 'team' : 'opp';
        for (const sa of STATS[a.pos]) for (const sb of STATS[b.pos]) add(rel, a, sa, b, sb);
      }
    }
  }
  const pairOut: Record<string, unknown> = {};
  for (const [key, e] of pairs) {
    if (e.n < 40) continue;
    const pa = e.a / e.n;
    const pb = e.b / e.n;
    const pab = e.ab / e.n;
    const denom = Math.sqrt(pa * (1 - pa) * pb * (1 - pb));
    const phi = denom > 0 ? (pab - pa * pb) / denom : 0;
    pairOut[key] = { n: e.n, pA: r3(pa), pB: r3(pb), pAB: r3(pab), phi: r3(phi) };
  }

  const out = {
    generatedAt: new Date().toISOString(),
    variant: V,
    weeks: [Math.min(...weeks), Math.max(...weeks)],
    playerGames: rows.length,
    stats,
    anytimeTd,
    pairs: pairOut,
  };
  fs.writeFileSync(outPath, JSON.stringify(out));
  console.log(`${rows.length} player-games, ${Object.keys(stats).length} stats, ${Object.keys(pairOut).length} pairs -> ${outPath}`);
}

main();
