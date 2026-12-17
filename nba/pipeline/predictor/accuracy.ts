/**
 * accuracy.json for the NBA page, from the backtest rows (backtest.ts, chosen model):
 * - per position x stat: the "typical game" multiplier (median actual / projection), how far off
 *   the typical number usually is (graded high / medium / low), how often the real result topped
 *   it, and how the page turns a line into a chance to hit — `ratio` (percentiles of actual /
 *   projection, scaled to the player) or `poisson` (count stats; better calibrated on 2026-27).
 * - ddCurve: double-double rate by the projected second-best of points / rebounds / assists.
 * - pairs: how two legs hit together (same player, teammates, opponents).
 *
 * Usage: npx tsx pipeline/predictor/accuracy.ts <backtest.jsonl> <out.json>
 */
import fs from 'node:fs';
import type { BacktestRow } from './backtest';

const STATS = ['min', 'pts', 'reb', 'ast', 'fg3m', 'stl', 'blk', 'tov', 'pra', 'pr', 'pa', 'ra', 'stocks'];
/** Count stats where a Poisson on the projection beat the spread method on 2026-27 (Brier). */
const POISSON = new Set(['reb', 'ast', 'fg3m', 'stl', 'blk', 'tov', 'stocks']);
const PAIR_STATS = ['pts', 'reb', 'ast', 'fg3m', 'pra', 'pr', 'pa', 'ra', 'stl', 'blk', 'tov', 'stocks', 'dd'];
const POS = ['G', 'F', 'C'];

const median = (xs: number[]) => {
  const v = [...xs].sort((a, b) => a - b);
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
};
const r3 = (x: number) => Math.round(x * 1000) / 1000;
const ddOf = (a: Record<string, number>) => ['pts', 'reb', 'ast'].filter((k) => a[k] >= 10).length >= 2;
export const ddX = (m: Record<string, number>) => [m.pts / 10, m.reb / 10, m.ast / 10].sort((a, b) => a - b)[1];

function main(): void {
  const [inPath, outPath] = process.argv.slice(2);
  const rows: BacktestRow[] = fs.readFileSync(inPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const stats: Record<string, unknown> = {};
  const typicalRatio: Record<string, number> = {};
  for (const pos of POS) {
    for (const st of STATS) {
      const set = rows.filter((r) => r.pos === pos && r.mean[st] > 0);
      if (set.length < 200) continue;
      const ratios = set.map((r) => r.actual[st] / r.mean[st]);
      const tr = median(ratios);
      typicalRatio[`${pos}|${st}`] = tr;
      const typ = set.map((r) => r.mean[st] * tr);
      const miss = median(set.map((r, i) => Math.abs(r.actual[st] - typ[i])));
      const meanTyp = typ.reduce((a, b) => a + b, 0) / typ.length;
      const rel = meanTyp > 0 ? miss / meanTyp : 1;
      const sorted = [...ratios].sort((a, b) => a - b);
      stats[`${pos}|${st}`] = {
        n: set.length,
        method: POISSON.has(st) ? 'poisson' : 'ratio',
        typicalRatio: r3(tr),
        medianMiss: Math.round(miss * 10) / 10,
        relMiss: r3(rel),
        grade: rel <= 0.25 ? 'high' : rel <= 0.4 ? 'medium' : 'low',
        overRate: r3(set.filter((r, i) => r.actual[st] > typ[i]).length / set.length),
        ratioQ: POISSON.has(st) ? null : Array.from({ length: 101 }, (_, k) => r3(sorted[Math.round((k / 100) * (sorted.length - 1))])),
      };
    }
  }

  // Double-double: rate by the projected second-best of pts/reb/ast (per 10), in bins.
  const edges = [0, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0, 1.1, 1.3, 9];
  const ddCurve: [number, number, number][] = [];
  for (let i = 0; i + 1 < edges.length; i++) {
    const set = rows.filter((r) => ddX(r.mean) >= edges[i] && ddX(r.mean) < edges[i + 1]);
    if (set.length < 20) continue;
    const x = set.reduce((s, r) => s + ddX(r.mean), 0) / set.length;
    ddCurve.push([r3(x), r3(set.filter((r) => ddOf(r.actual)).length / set.length), set.length]);
  }

  // Pairs: "hit" = beat the typical number (double-double: had one).
  const hit = (r: BacktestRow, st: string): boolean | null => {
    if (st === 'dd') return ddOf(r.actual);
    const tr = typicalRatio[`${r.pos}|${st}`];
    if (tr == null || !(r.mean[st] > 0)) return null;
    return r.actual[st] > r.mean[st] * tr;
  };
  type Acc = { n: number; a: number; b: number; ab: number };
  const pairs = new Map<string, Acc>();
  const add = (rel: string, ra: BacktestRow, sa: string, rb: BacktestRow, sb: string) => {
    const ha = hit(ra, sa);
    const hb = hit(rb, sb);
    if (ha == null || hb == null) return;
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
  const byGame = new Map<number, BacktestRow[]>();
  for (const r of rows) (byGame.get(r.gameId) ?? byGame.set(r.gameId, []).get(r.gameId)!).push(r);
  for (const r of rows) for (let i = 0; i < PAIR_STATS.length; i++) for (let j = i + 1; j < PAIR_STATS.length; j++) add('player', r, PAIR_STATS[i], r, PAIR_STATS[j]);
  for (const game of byGame.values()) {
    for (let i = 0; i < game.length; i++) {
      for (let j = i + 1; j < game.length; j++) {
        const rel = game[i].team === game[j].team ? 'team' : 'opp';
        for (const sa of PAIR_STATS) for (const sb of PAIR_STATS) add(rel, game[i], sa, game[j], sb);
      }
    }
  }
  const pairOut: Record<string, unknown> = {};
  for (const [key, e] of pairs) {
    if (e.n < 100) continue;
    const pa = e.a / e.n;
    const pb = e.b / e.n;
    const pab = e.ab / e.n;
    const den = Math.sqrt(pa * (1 - pa) * pb * (1 - pb));
    const phi = den > 0 ? (pab - pa * pb) / den : 0;
    // Kept only if real (|phi| x sqrt(n) >= 2) AND big enough to matter (|phi| >= 0.05): with tens of
    // thousands of games, a 49%-vs-50% difference is "significant" but useless. Missing = no clear link.
    if (Math.abs(phi) * Math.sqrt(e.n) < 2 || Math.abs(phi) < 0.05) continue;
    pairOut[key] = { n: e.n, pA: r3(pa), pB: r3(pb), pAB: r3(pab), phi: r3(phi) };
  }
  const seasons = [...new Set(rows.map((r) => r.season))].sort();
  const out = { generatedAt: new Date().toISOString(), seasons, playerGames: rows.length, stats, ddCurve, pairs: pairOut };
  fs.writeFileSync(outPath, JSON.stringify(out));
  console.log(`${rows.length} player-games, ${Object.keys(stats).length} stat cells, ${ddCurve.length} dd bins, ${Object.keys(pairOut).length} linked pairs -> ${outPath}`);
}

if (require.main === module) main();
