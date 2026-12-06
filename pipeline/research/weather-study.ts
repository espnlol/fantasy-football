/**
 * How did actual kickoff weather move real stats against the model's (weather-blind) projections?
 * Joins a backtest.ts output with research/game-weather-<season>.json and compares, per weather
 * bucket, total actual vs total projected for each stat — relative to dry/calm games, so the
 * model's general bias cancels out. Then checks whether a multiplier fitted on weeks 4-8 makes
 * weeks 9-13 more accurate.
 *
 * Usage: npx tsx pipeline/research/weather-study.ts <backtest.jsonl> <game-weather.json> [variant]
 */
import fs from 'node:fs';

type Pos = 'WR' | 'RB' | 'QB' | 'TE';
interface Row {
  week: number;
  pos: Pos;
  team: string;
  opp: string;
  regular: boolean;
  variants: Record<string, { mid: Record<string, number> }>;
  actual: Record<string, number>;
}
interface Wx { week: number; home: string; away: string; tempF: number | null; windMph: number | null; precipIn: number | null; snowIn: number | null }

const STATS: Record<Pos, string[]> = {
  QB: ['attempts', 'completions', 'passYards', 'longestPass', 'rushYards'],
  RB: ['carries', 'rushYards', 'recYards'],
  WR: ['receptions', 'recYards', 'longestRec'],
  TE: ['receptions', 'recYards'],
};

function main(): void {
  const [btFile, wxFile, variantArg] = process.argv.slice(2);
  const rows: Row[] = fs.readFileSync(btFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r: Row) => r.regular);
  const wx: Wx[] = JSON.parse(fs.readFileSync(wxFile, 'utf8'));
  const variant = variantArg ?? 'tuned+volume';
  const wxFor = (r: Row) => wx.find((w) => w.week === r.week && (w.home === r.team || w.away === r.team));
  const joined = rows.map((r) => ({ r, w: wxFor(r) })).filter((x) => x.w && x.w.precipIn != null) as { r: Row; w: Wx }[];
  console.log(`${joined.length} regular player-games in outdoor games with weather (of ${rows.length})\n`);

  const buckets: [string, (w: Wx) => boolean][] = [
    ['dry & calm (<0.02in, wind <10)', (w) => (w.precipIn ?? 0) < 0.02 && (w.windMph ?? 0) < 10],
    ['light rain (0.02-0.1in)', (w) => (w.precipIn ?? 0) >= 0.02 && (w.precipIn ?? 0) < 0.1],
    ['rain (>=0.1in over 4h)', (w) => (w.precipIn ?? 0) >= 0.1],
    ['wind 10-15 mph', (w) => (w.windMph ?? 0) >= 10 && (w.windMph ?? 0) < 15],
    ['wind 15+ mph', (w) => (w.windMph ?? 0) >= 15],
    ['cold (<=35F)', (w) => (w.tempF ?? 99) <= 35],
  ];
  const ratio = (set: { r: Row }[], stat: string) => {
    let a = 0;
    let m = 0;
    let n = 0;
    for (const { r } of set) {
      const mid = r.variants[variant]?.mid?.[stat];
      if (mid == null || !STATS[r.pos].includes(stat)) continue;
      a += r.actual[stat] ?? 0;
      m += mid;
      n++;
    }
    return { n, ratio: m > 0 ? a / m : NaN };
  };
  const allStats = [...new Set(Object.values(STATS).flat())];
  const games = (set: { w: Wx }[]) => new Set(set.map((x) => `${x.w.week}|${x.w.home}`)).size;
  for (const [label, test] of buckets) {
    const set = joined.filter((x) => test(x.w));
    const base = joined.filter((x) => buckets[0][1](x.w));
    const cells = allStats
      .map((st) => {
        const b = ratio(base, st);
        const v = ratio(set, st);
        if (v.n < 8) return null;
        return `${st} ${((v.ratio / b.ratio - 1) * 100).toFixed(0)}% (n${v.n})`;
      })
      .filter(Boolean);
    console.log(`${label.padEnd(32)} ${games(set)} games | vs dry/calm: ${cells.join(' | ')}`);
  }

  // Out of sample: fit a rain multiplier per stat on weeks 4-8, apply to rainy games in 9-13.
  console.log('\nRain adjustment fitted on weeks 4-8, tested on rainy games in weeks 9-13 (average miss):');
  const rainy = (w: Wx) => (w.precipIn ?? 0) >= 0.05;
  for (const st of allStats) {
    const fit = (wkLo: number, wkHi: number) => {
      const inRange = joined.filter((x) => x.r.week >= wkLo && x.r.week <= wkHi);
      const wet = ratio(inRange.filter((x) => rainy(x.w)), st);
      const dry = ratio(inRange.filter((x) => !rainy(x.w)), st);
      return { mult: wet.ratio / dry.ratio, n: wet.n };
    };
    const f = fit(4, 8);
    const test = joined.filter((x) => x.r.week >= 9 && rainy(x.w) && STATS[x.r.pos].includes(st) && x.r.variants[variant]?.mid?.[st] != null);
    if (test.length < 8 || f.n < 8 || !Number.isFinite(f.mult)) continue;
    const before = test.reduce((s, x) => s + Math.abs(x.r.variants[variant].mid[st] - (x.r.actual[st] ?? 0)), 0) / test.length;
    const after = test.reduce((s, x) => s + Math.abs(x.r.variants[variant].mid[st] * f.mult - (x.r.actual[st] ?? 0)), 0) / test.length;
    console.log(`  ${st.padEnd(12)} fitted x${f.mult.toFixed(2)} (n${f.n}) -> miss ${before.toFixed(2)} -> ${after.toFixed(2)} (${((after / before - 1) * 100).toFixed(1)}%, n${test.length})`);
  }
}

main();
