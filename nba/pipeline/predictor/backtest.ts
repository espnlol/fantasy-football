/**
 * Point-in-time backtest of the NBA model: every regular's game in 2025-26 (tuning season) and
 * 2026-27 so far (check season), projected from only what was known before that day. Scores each
 * variant by average miss per stat, and writes the chosen variant's rows for accuracy.json.
 *
 * Usage: npx tsx pipeline/predictor/backtest.ts [out.jsonl] [variantName]
 */
import fs from 'node:fs';
import { loadSeasons, PlayerGame } from './data';
import { BASE, Context, Params, actualOf, buildContext, isBackToBack, project } from './model';
import { VARIANTS } from './variants';

const SEASONS = [2026, 2027];
const LOAD = [2025, 2026, 2027]; // 2024-25 only feeds 2025-26's last-season prior
const SCORE_STATS = ['min', 'pts', 'reb', 'ast', 'fg3m', 'pra', 'stl', 'blk', 'tov'];

export interface BacktestRow {
  season: number;
  date: number;
  id: number;
  name: string;
  pos: string;
  team: string;
  opp: string;
  home: boolean;
  b2b: boolean;
  gameId: number;
  mean: Record<string, number>;
  actual: Record<string, number>;
  teammatesOut: number; // prior-average minutes of regular teammates who missed this game
  teammatesOutSame: number; // ...of those, at his position group
}

async function main() {
  const outPath = process.argv[2];
  const keep = process.argv[3];
  const data = await loadSeasons(LOAD);
  const ctxCache = new Map<string, Context>();
  const ctxFor = (season: number, date: number) => {
    const k = `${season}|${date}`;
    let c = ctxCache.get(k);
    if (!c) ctxCache.set(k, (c = buildContext(data, season, date)));
    return c;
  };
  const variants: Params[] = VARIANTS.length ? VARIANTS : [BASE];
  const err = new Map<string, Map<string, { n: number; abs: number }>>(); // variant|season -> stat
  const rowsOut: string[] = [];

  // Team rosters per game, to find regulars who missed it.
  const playedBy = new Map<number, Set<number>>(); // gameId -> player ids who played
  for (const p of data.players.values()) for (const g of p.games) (playedBy.get(g.gameId) ?? playedBy.set(g.gameId, new Set()).get(g.gameId)!).add(p.id);
  const teamRegulars = (team: string, season: number, date: number) => {
    const out: { id: number; min: number; pos: string }[] = [];
    for (const p of data.players.values()) {
      const prior = p.games.filter((g) => g.season === season && g.date < date);
      if (prior.length < 5 || prior[prior.length - 1].team !== team) continue;
      const last = prior.slice(-10);
      const m = last.reduce((s, g) => s + g.s.min, 0) / last.length;
      if (m >= 20 && prior[prior.length - 1].date >= date - 14 * 86_400_000) out.push({ id: p.id, min: m, pos: p.pos });
    }
    return out;
  };
  const regCache = new Map<string, { id: number; min: number; pos: string }[]>();

  let rows = 0;
  for (const p of data.players.values()) {
    const bySeason = new Map<number, PlayerGame[]>();
    for (const g of p.games) (bySeason.get(g.season) ?? bySeason.set(g.season, []).get(g.season)!).push(g);
    for (const season of SEASONS) {
      const games = bySeason.get(season) ?? [];
      const lastSeason = bySeason.get(season - 1) ?? [];
      for (let i = 5; i < games.length; i++) {
        const g = games[i];
        const prior = games.slice(0, i);
        const last10 = prior.slice(-10);
        if (last10.reduce((s, x) => s + x.s.min, 0) / last10.length < 15) continue;
        if (prior[prior.length - 1].team !== g.team) continue; // just traded: skip
        const ctx = ctxFor(season, g.date);
        const b2b = isBackToBack(prior, data.teamGames.get(g.team), g.date);
        const rk = `${g.team}|${season}|${g.date}`;
        let regs = regCache.get(rk);
        if (!regs) regCache.set(rk, (regs = teamRegulars(g.team, season, g.date)));
        const played = playedBy.get(g.gameId) ?? new Set();
        const outRegs = regs.filter((r) => r.id !== p.id && !played.has(r.id));
        const teammatesOut = outRegs.reduce((s, r) => s + r.min, 0);
        const teammatesOutSame = outRegs.filter((r) => r.pos === p.pos).reduce((s, r) => s + r.min, 0);
        const actual = actualOf(g);
        let kept: Record<string, number> | null = null;
        for (const v of variants) {
          const proj = project(p, prior, lastSeason, { opp: g.opp, home: g.home, date: g.date, b2b, outSameMin: teammatesOutSame, outOtherMin: teammatesOut - teammatesOutSame }, ctx, v);
          if (!proj) continue;
          const key = `${v.name}|${season}`;
          let m = err.get(key);
          if (!m) err.set(key, (m = new Map()));
          for (const st of SCORE_STATS) {
            const e = m.get(st) ?? { n: 0, abs: 0 };
            e.n++;
            e.abs += Math.abs(proj.mean[st] - actual[st]);
            m.set(st, e);
          }
          if (v.name === (keep ?? variants[variants.length - 1].name)) kept = proj.mean;
        }
        if (outPath && kept) {
          const row: BacktestRow = { season, date: g.date, id: p.id, name: p.name, pos: p.pos, team: g.team, opp: g.opp, home: g.home, b2b, gameId: g.gameId, mean: kept, actual, teammatesOut, teammatesOutSame };
          rowsOut.push(JSON.stringify(row));
        }
        rows++;
      }
    }
  }
  console.log(`${rows} player-games (regulars: 15+ min over his last 10, 5+ games this season)\n`);
  const header = ['variant'.padEnd(34), ...SCORE_STATS.map((s) => s.padStart(6))].join(' ');
  for (const season of SEASONS) {
    console.log(`${season === 2026 ? '2025-26 (tuning)' : '2026-27 so far (check)'} — average miss`);
    console.log(header);
    const base = err.get(`${variants[0].name}|${season}`)!;
    for (const v of variants) {
      const m = err.get(`${v.name}|${season}`);
      if (!m) continue;
      const cells = SCORE_STATS.map((st) => {
        const e = m.get(st)!;
        const b = base.get(st)!;
        const mae = e.abs / e.n;
        const pct = ((mae / (b.abs / b.n) - 1) * 100).toFixed(1);
        return (v === variants[0] ? mae.toFixed(2) : `${pct}%`).padStart(6);
      });
      console.log([v.name.padEnd(34), ...cells].join(' '));
    }
    console.log('');
  }
  if (outPath) {
    fs.writeFileSync(outPath, rowsOut.join('\n') + '\n');
    console.log(`wrote ${rowsOut.length} rows -> ${outPath}`);
  }
}

main();
