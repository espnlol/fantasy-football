/** Follow-up to context-study.ts: split pace into the opponent's plays-faced vs the team's own
 * pace, grid the QB-out and air-yards adjustments, and judge each on BOTH halves of the season. */
import fs from 'node:fs';
import { buildLeagueContext, LeagueContext } from '../matchup/gameContext';

type Pos = 'WR' | 'RB' | 'QB' | 'TE';
interface Row {
  week: number; pos: Pos; team: string; opp: string; regular: boolean;
  variants: Record<string, { mid: Record<string, number> }>;
  actual: Record<string, number>; prior: Record<string, number>[];
  context: { paceRatio: number; marginDiff: number; qbOut: boolean; oppTopCbOut: boolean };
}
const V = 'tuned+volume';
const rows: Row[] = fs.readFileSync(process.argv[2], 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r: Row) => r.regular);
const mid = (r: Row, st: string) => r.variants[V]?.mid?.[st];
const halves: [string, (r: Row) => boolean][] = [['wk4-8', (r) => r.week <= 8], ['wk9-13', (r) => r.week >= 9]];
function miss(set: Row[], st: string, adj: (r: Row, m: number) => number) {
  let b = 0, a = 0, n = 0;
  for (const r of set) { const m = mid(r, st); if (m == null) continue; const act = r.actual[st] ?? 0; b += Math.abs(m - act); a += Math.abs(adj(r, m) - act); n++; }
  return `${(((a / b) - 1) * 100).toFixed(1).padStart(5)}% (n${n})`;
}
const both = (set: Row[], st: string, adj: (r: Row, m: number) => number) => halves.map(([l, f]) => `${l} ${miss(set.filter(f), st, adj)}`).join(' | ');

async function main() {
  const leagues = new Map<number, LeagueContext>();
  for (const w of new Set(rows.map((r) => r.week))) leagues.set(w, await buildLeagueContext(2026, w));
  const oppFaced = (r: Row) => { const L = leagues.get(r.week)!; const o = L.teams.get(r.opp); return o ? o.playsFaced / L.leaguePlays - 1 : 0; };
  const ownPace = (r: Row) => { const L = leagues.get(r.week)!; const t = L.teams.get(r.team); return t ? t.plays / L.leaguePlays - 1 : 0; };

  console.log('Pace — opponent plays faced (elasticity e: mid x (1 + e*x)):');
  for (const [pos, st] of [['QB', 'attempts'], ['QB', 'completions'], ['QB', 'passYards'], ['RB', 'carries'], ['RB', 'rushYards'], ['WR', 'receptions'], ['WR', 'recYards'], ['TE', 'receptions'], ['TE', 'recYards']] as [Pos, string][]) {
    const set = rows.filter((r) => r.pos === pos);
    for (const e of [0.25, 0.5]) console.log(`  ${pos} ${st.padEnd(11)} e=${e}: ${both(set, st, (r, m) => m * (1 + e * oppFaced(r)))}`);
  }
  console.log('\nPace — team own pace (regression: e<0 pulls a fast team back):');
  for (const [pos, st] of [['QB', 'attempts'], ['QB', 'passYards'], ['WR', 'recYards'], ['TE', 'receptions']] as [Pos, string][]) {
    const set = rows.filter((r) => r.pos === pos);
    for (const e of [-0.25, -0.5]) console.log(`  ${pos} ${st.padEnd(11)} e=${e}: ${both(set, st, (r, m) => m * (1 + e * ownPace(r)))}`);
  }

  console.log('\nQB out -> receivers (multiplier on games the starting QB missed):');
  const rec = rows.filter((r) => r.pos !== 'QB');
  for (const st of ['receptions', 'recYards', 'longestRec']) {
    for (const k of [0.97, 0.95, 0.92, 0.9]) console.log(`  ${st.padEnd(11)} x${k}: ${both(rec.filter((r) => r.context.qbOut), st, (r, m) => m * k)}`);
  }
  console.log('  by position (actual/projected, QB out vs in):');
  for (const pos of ['WR', 'TE', 'RB'] as Pos[]) {
    for (const st of ['receptions', 'recYards']) {
      const ratio = (s: Row[]) => s.reduce((a, r) => a + (r.actual[st] ?? 0), 0) / s.reduce((a, r) => a + (mid(r, st) ?? 0), 0);
      const set = rows.filter((r) => r.pos === pos);
      const out = set.filter((r) => r.context.qbOut);
      console.log(`    ${pos} ${st.padEnd(11)} ${((ratio(out) / ratio(set.filter((r) => !r.context.qbOut)) - 1) * 100).toFixed(0)}% (n${out.length})`);
    }
  }

  console.log('\nAir yards blend (WR/TE):');
  const recv = rows.filter((r) => r.pos === 'WR' || r.pos === 'TE');
  let y = 0, ay = 0;
  for (const r of recv) for (const g of r.prior) { y += g.recYards ?? 0; ay += g.airYards ?? 0; }
  const ypay = y / ay;
  const airAdj = (w: number) => (r: Row, m: number) => {
    const ayg = r.prior.reduce((s, g) => s + (g.airYards ?? 0), 0);
    const yg = r.prior.reduce((s, g) => s + (g.recYards ?? 0), 0);
    if (yg <= 0 || ayg <= 0) return m;
    return m * (1 - w + w * ((ayg * ypay) / yg));
  };
  for (const st of ['recYards', 'longestRec']) for (const w of [0.1, 0.15, 0.2, 0.25, 0.35]) console.log(`  ${st.padEnd(11)} w=${w}: ${both(recv, st, airAdj(w))}`);
  for (const pos of ['WR', 'TE'] as Pos[]) for (const st of ['recYards', 'longestRec']) console.log(`  ${pos} ${st.padEnd(11)} w=0.2: ${both(recv.filter((r) => r.pos === pos), st, airAdj(0.2))}`);
}
main();
