/**
 * Tests game-context factors against the model's projections on played games (backtest.ts rows
 * with `context`): the team's starting QB out (receivers), game script (team strength gap), pace
 * (expected plays), air yards (receivers), and the opponent's top cornerback out. Each factor is
 * fitted on weeks 4-8 and judged by whether it cuts misses on weeks 9-13.
 *
 * Usage: npx tsx pipeline/research/context-study.ts <backtest.jsonl> [variant]
 */
import fs from 'node:fs';

type Pos = 'WR' | 'RB' | 'QB' | 'TE';
interface Row {
  week: number;
  pos: Pos;
  regular: boolean;
  variants: Record<string, { mid: Record<string, number> }>;
  actual: Record<string, number>;
  prior: Record<string, number>[];
  context: { paceRatio: number; marginDiff: number; qbOut: boolean; oppTopCbOut: boolean };
}
const V = process.argv[3] ?? 'tuned+volume';
const rows: Row[] = fs.readFileSync(process.argv[2], 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r: Row) => r.regular);
const mid = (r: Row, st: string) => r.variants[V]?.mid?.[st];
const early = (r: Row) => r.week <= 8;
const late = (r: Row) => r.week >= 9;

function missChange(set: Row[], st: string, adj: (r: Row, m: number) => number) {
  let b = 0;
  let a = 0;
  let n = 0;
  for (const r of set) {
    const m = mid(r, st);
    if (m == null) continue;
    const act = r.actual[st] ?? 0;
    b += Math.abs(m - act);
    a += Math.abs(adj(r, m) - act);
    n++;
  }
  return { n, before: n ? b / n : NaN, after: n ? a / n : NaN };
}
const fmt = (x: { n: number; before: number; after: number }) =>
  `${x.before.toFixed(2)} -> ${x.after.toFixed(2)} (${((x.after / x.before - 1) * 100).toFixed(1)}%, n${x.n})`;

/** Least-squares slope b in actual = mid * (1 + b*x), fitted on `set`. */
function fitSlope(set: Row[], st: string, x: (r: Row) => number) {
  let num = 0;
  let den = 0;
  for (const r of set) {
    const m = mid(r, st);
    if (m == null || m <= 0) continue;
    const xv = x(r);
    num += m * xv * ((r.actual[st] ?? 0) - m);
    den += m * m * xv * xv;
  }
  return den > 0 ? num / den : 0;
}
function ratio(set: Row[], st: string) {
  let a = 0;
  let m = 0;
  let n = 0;
  for (const r of set) {
    const v = mid(r, st);
    if (v == null) continue;
    a += r.actual[st] ?? 0;
    m += v;
    n++;
  }
  return { r: m > 0 ? a / m : NaN, n };
}

const byPos = (ps: Pos[]) => rows.filter((r) => ps.includes(r.pos));

console.log(`${rows.length} regular player-games\n`);
console.log('1) Starting QB out -> receivers (actual vs projection, relative to games with the QB in):');
for (const st of ['receptions', 'recYards', 'longestRec']) {
  const set = byPos(['WR', 'TE', 'RB']);
  const out = ratio(set.filter((r) => r.context.qbOut), st);
  const inn = ratio(set.filter((r) => !r.context.qbOut), st);
  const fitE = ratio(set.filter((r) => early(r) && r.context.qbOut), st).r / ratio(set.filter((r) => early(r) && !r.context.qbOut), st).r;
  const test = missChange(set.filter((r) => late(r) && r.context.qbOut), st, (r, m) => m * fitE);
  console.log(`   ${st.padEnd(11)} QB out: ${((out.r / inn.r - 1) * 100).toFixed(0)}% (n${out.n}) | fitted wk4-8 x${fitE.toFixed(2)} -> wk9-13 QB-out games miss ${fmt(test)}`);
}

console.log('\n2) Game script (team margin rating minus opponent, per 10 pts):');
for (const [pos, st] of [['QB', 'attempts'], ['QB', 'passYards'], ['RB', 'carries'], ['RB', 'rushYards'], ['WR', 'recYards'], ['TE', 'recYards']] as [Pos, string][]) {
  const set = byPos([pos]);
  const x = (r: Row) => r.context.marginDiff / 10;
  const bAll = fitSlope(set, st, x);
  const bE = fitSlope(set.filter(early), st, x);
  const test = missChange(set.filter(late), st, (r, m) => m * (1 + bE * x(r)));
  console.log(`   ${pos} ${st.padEnd(10)} slope all ${bAll >= 0 ? '+' : ''}${(bAll * 100).toFixed(1)}%/10pts | fitted wk4-8 ${(bE * 100).toFixed(1)}% -> wk9-13 miss ${fmt(test)}`);
}

console.log('\n3) Pace (expected plays vs league average):');
for (const [pos, st] of [['QB', 'attempts'], ['QB', 'passYards'], ['RB', 'carries'], ['RB', 'rushYards'], ['WR', 'receptions'], ['WR', 'recYards'], ['TE', 'receptions']] as [Pos, string][]) {
  const set = byPos([pos]);
  const x = (r: Row) => r.context.paceRatio - 1;
  const bAll = fitSlope(set, st, x);
  const bE = fitSlope(set.filter(early), st, x);
  const test = missChange(set.filter(late), st, (r, m) => m * (1 + bE * x(r)));
  console.log(`   ${pos} ${st.padEnd(10)} elasticity all ${bAll.toFixed(2)} | fitted wk4-8 ${bE.toFixed(2)} -> wk9-13 miss ${fmt(test)}`);
}

console.log('\n4) Air yards (receivers): blend projection toward what his air yards imply');
const lgYPAY = (() => {
  let y = 0;
  let ay = 0;
  for (const r of byPos(['WR', 'TE'])) for (const g of r.prior) { y += g.recYards ?? 0; ay += g.airYards ?? 0; }
  return ay > 0 ? y / ay : 0;
})();
console.log(`   league receiving yards per air yard (WR/TE): ${lgYPAY.toFixed(2)}`);
const airAdj = (w: number) => (r: Row, m: number) => {
  const games = r.prior.length;
  const ay = r.prior.reduce((s, g) => s + (g.airYards ?? 0), 0) / games;
  const yds = r.prior.reduce((s, g) => s + (g.recYards ?? 0), 0) / games;
  if (yds <= 0 || ay <= 0) return m;
  return m * (1 - w + w * ((ay * lgYPAY) / yds));
};
for (const st of ['recYards', 'longestRec']) {
  for (const w of [0.25, 0.5]) {
    const e = missChange(byPos(['WR', 'TE']).filter(early), st, airAdj(w));
    const l = missChange(byPos(['WR', 'TE']).filter(late), st, airAdj(w));
    console.log(`   ${st.padEnd(11)} blend ${w}: wk4-8 ${fmt(e)} | wk9-13 ${fmt(l)}`);
  }
}

console.log("\n5) Opponent's top cornerback out -> WRs:");
for (const st of ['receptions', 'recYards']) {
  const set = byPos(['WR']);
  const out = ratio(set.filter((r) => r.context.oppTopCbOut), st);
  const inn = ratio(set.filter((r) => !r.context.oppTopCbOut), st);
  const fitE = ratio(set.filter((r) => early(r) && r.context.oppTopCbOut), st).r / ratio(set.filter((r) => early(r) && !r.context.oppTopCbOut), st).r;
  const test = missChange(set.filter((r) => late(r) && r.context.oppTopCbOut), st, (r, m) => m * fitE);
  console.log(`   ${st.padEnd(11)} CB1 out: ${((out.r / inn.r - 1) * 100).toFixed(0)}% (n${out.n}) | fitted wk4-8 x${fitE.toFixed(2)} -> wk9-13 miss ${fmt(test)}`);
}
