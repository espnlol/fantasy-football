/**
 * Scores the model variants a backtest.ts run stored side by side on the same player-games, plus
 * the research checks (home/away, rest days, red-zone opportunities). Regular contributors only.
 *
 * Usage: npx tsx pipeline/backtest-compare.ts <backtest.jsonl>
 */
import fs from 'node:fs';

type Pos = 'WR' | 'RB' | 'QB' | 'TE';
interface Variant { score: number; mid: Record<string, number>; typical: Record<string, number> }
interface Row {
  week: number;
  pos: Pos;
  regular: boolean;
  home: boolean | null;
  rest: number | null;
  variants: Record<string, Variant>;
  tdChance: Record<string, number | null>;
  prior: Record<string, number>[];
  actual: Record<string, number>;
}

const STATS: Record<Pos, string[]> = {
  WR: ['receptions', 'recYards', 'longestRec', 'recTd'],
  TE: ['receptions', 'recYards', 'longestRec', 'recTd'],
  RB: ['carries', 'rushYards', 'receptions', 'recYards', 'rushRecYards', 'longestRush', 'totalTd'],
  QB: ['attempts', 'completions', 'passYards', 'rushYards', 'passRushYards', 'longestPass', 'passTd', 'interceptions'],
};
const MAIN: Record<Pos, string> = { WR: 'recYards', TE: 'recYards', RB: 'rushYards', QB: 'passYards' };
const f = (n: number, d = 2) => n.toFixed(d);
const pct = (n: number) => `${n >= 0 ? '+' : ''}${(n * 100).toFixed(1)}%`;

function mae(rows: Row[], variant: string, pos: Pos, stat: string, field: 'mid' | 'typical' = 'mid'): { n: number; mae: number } {
  let n = 0;
  let e = 0;
  for (const r of rows) {
    if (r.pos !== pos) continue;
    const v = r.variants[variant]?.[field]?.[stat];
    if (v == null) continue;
    n++;
    e += Math.abs(v - (r.actual[stat] ?? 0));
  }
  return { n, mae: n ? e / n : NaN };
}

function main(): void {
  const all: Row[] = fs.readFileSync(process.argv[2], 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const rows = all.filter((r) => r.regular);
  const names = Object.keys(rows[0].variants);
  const LIVE = names[0];
  const NEW = process.argv[3] ?? names[names.length - 1];
  console.log(`${rows.length} regular player-games (of ${all.length}), weeks ${Math.min(...rows.map((r) => r.week))}-${Math.max(...rows.map((r) => r.week))}\n`);

  console.log('=== Average miss per stat, every variant (lower = better) ===');
  names.forEach((n, i) => console.log(`  V${i} = ${n}`));
  console.log('stat'.padEnd(18) + names.map((_, i) => `V${i}`.padStart(8)).join(''));
  for (const pos of ['QB', 'RB', 'WR', 'TE'] as Pos[]) {
    for (const stat of STATS[pos]) {
      console.log(`${pos} ${stat}`.padEnd(18) + names.map((n) => f(mae(rows, n, pos, stat).mae).padStart(8)).join(''));
    }
  }

  console.log(`\n=== Before vs after: ${LIVE} -> ${NEW}, out of sample by half ===`);
  const halves: [string, Row[]][] = [['weeks 4-8', rows.filter((r) => r.week <= 8)], ['weeks 9-13', rows.filter((r) => r.week >= 9)], ['all', rows]];
  for (const pos of ['QB', 'RB', 'WR', 'TE'] as Pos[]) {
    for (const stat of STATS[pos]) {
      const cells = halves.map(([label, set]) => {
        const a = mae(set, LIVE, pos, stat);
        const b = mae(set, NEW, pos, stat);
        return `${label} ${f(a.mae)}->${f(b.mae)} (${pct(b.mae / a.mae - 1)})`;
      });
      console.log(`${pos} ${stat}`.padEnd(18) + cells.join('  |  '));
    }
  }

  console.log(`\n=== Typical game vs projection (${NEW}) ===`);
  for (const pos of ['QB', 'RB', 'WR', 'TE'] as Pos[]) {
    for (const stat of STATS[pos]) {
      const t = mae(rows, NEW, pos, stat, 'typical');
      if (!t.n) continue;
      const m = mae(rows, NEW, pos, stat, 'mid');
      const sub = rows.filter((r) => r.pos === pos && r.variants[NEW].typical[stat] != null);
      const overMid = sub.filter((r) => r.actual[stat] > r.variants[NEW].mid[stat]).length / sub.length;
      const overTyp = sub.filter((r) => r.actual[stat] > r.variants[NEW].typical[stat]).length / sub.length;
      console.log(`${pos} ${stat}`.padEnd(18) + `miss: projection ${f(m.mae)} vs typical ${f(t.mae)} | real number went OVER: projection ${f(overMid * 100, 0)}%, typical ${f(overTyp * 100, 0)}% (50% = even)`);
    }
  }

  console.log('\n=== Anytime-TD chance: calibration and error score (lower = better) ===');
  const TD: Record<Pos, string> = { WR: 'recTd', TE: 'recTd', RB: 'totalTd', QB: '' };
  for (const model of ['rate', 'redZone', 'blend']) {
    let brier = 0;
    let n = 0;
    const buckets = new Map<number, { n: number; p: number; hit: number }>();
    for (const r of rows) {
      const p = r.tdChance?.[model];
      if (p == null || !TD[r.pos]) continue;
      const prob = p / 100;
      const hit = (r.actual[TD[r.pos]] ?? 0) >= 1 ? 1 : 0;
      brier += (prob - hit) ** 2;
      n++;
      const k = Math.min(6, Math.floor(prob * 10));
      const b = buckets.get(k) ?? { n: 0, p: 0, hit: 0 };
      b.n++;
      b.p += prob;
      b.hit += hit;
      buckets.set(k, b);
    }
    const cal = [...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([k, b]) => `${k * 10}%+: says ${f((b.p / b.n) * 100, 0)}% real ${f((b.hit / b.n) * 100, 0)}% (n${b.n})`);
    console.log(`${model.padEnd(8)} error ${f(brier / n, 4)} | ${cal.join(' | ')}`);
  }

  // Research: residual of the NEW model's main-stat projection, by situation.
  const resid = (r: Row) => {
    const m = r.variants[NEW].mid[MAIN[r.pos]];
    return m > 0 ? (r.actual[MAIN[r.pos]] ?? 0) / m - 1 : null;
  };
  const summarize = (set: Row[]) => {
    const xs = set.map(resid).filter((x): x is number => x != null).map((x) => Math.max(-1, Math.min(2, x)));
    const n = xs.length;
    const mean = xs.reduce((t, x) => t + x, 0) / (n || 1);
    const sd = Math.sqrt(xs.reduce((t, x) => t + (x - mean) ** 2, 0) / Math.max(1, n - 1));
    return { n, mean, se: sd / Math.sqrt(n || 1) };
  };
  const line = (label: string, set: Row[]) => {
    const s = summarize(set);
    return `${label} n=${s.n} ${pct(s.mean)} (±${(s.se * 100 * 1.96).toFixed(1)}%)`;
  };

  console.log('\n=== Research: actual vs projection (main yardage stat), average gap with 95% range ===');
  console.log('(a gap whose ± range includes 0% is indistinguishable from noise)');
  for (const pos of ['ALL', 'QB', 'RB', 'WR', 'TE'] as const) {
    const set = pos === 'ALL' ? rows : rows.filter((r) => r.pos === pos);
    console.log(`${pos.padEnd(4)} home/away: ${line('home', set.filter((r) => r.home === true))} | ${line('away', set.filter((r) => r.home === false))}`);
  }
  for (const pos of ['ALL', 'QB', 'RB', 'WR', 'TE'] as const) {
    const set = pos === 'ALL' ? rows : rows.filter((r) => r.pos === pos);
    console.log(
      `${pos.padEnd(4)} rest: ${line('short week (<=5 days)', set.filter((r) => r.rest != null && r.rest <= 5))} | ${line('normal (6-8)', set.filter((r) => r.rest != null && r.rest >= 6 && r.rest <= 8))} | ${line('extra (9-12)', set.filter((r) => r.rest != null && r.rest >= 9 && r.rest <= 12))} | ${line('off a bye (13+)', set.filter((r) => r.rest != null && r.rest >= 13))}`,
    );
  }

  // Red zone: do recent red-zone opportunities explain TDs the TD-rate model misses?
  console.log('\n=== Research: red-zone share vs TDs (WR/TE/RB) ===');
  const tdRows = rows.filter((r) => TD[r.pos] && r.tdChance?.rate != null);
  const rzRecent = (r: Row) => {
    const p = [...r.prior].sort((a, b) => a.week - b.week).slice(-4);
    return p.reduce((t, g) => t + (g.rzTargets ?? 0) + (g.rzCarries ?? 0), 0) / (p.length || 1);
  };
  const terc = [...tdRows].sort((a, b) => rzRecent(a) - rzRecent(b));
  const third = Math.ceil(terc.length / 3);
  [terc.slice(0, third), terc.slice(third, 2 * third), terc.slice(2 * third)].forEach((set, i) => {
    const said = set.reduce((t, r) => t + (r.tdChance.rate ?? 0), 0) / set.length;
    const real = (set.filter((r) => (r.actual[TD[r.pos]] ?? 0) >= 1).length / set.length) * 100;
    const rz = set.reduce((t, r) => t + rzRecent(r), 0) / set.length;
    console.log(`${['fewest', 'middle', 'most'][i]} red-zone looks (avg ${f(rz, 1)}/gm last 4): TD-rate model said ${f(said, 0)}%, real ${f(real, 0)}%`);
  });
}

main();
