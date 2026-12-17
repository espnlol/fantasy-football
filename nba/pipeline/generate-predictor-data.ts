/**
 * Builds the NBA Player Predictor's data files (public/predictor-data): one file per team with
 * every rostered player's projections for his team's next games, plus index.json. Box scores from
 * sportsdataverse (ESPN-built), schedule / rosters / injury report from ESPN's public API. No
 * sportsbook lines anywhere. accuracy.json comes from the backtest (predictor/accuracy.ts).
 *
 * Usage: npx tsx pipeline/generate-predictor-data.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadSeasons, PlayerGame, PlayerLog } from './predictor/data';
import { buildContext, defenseFactor, isBackToBack, paceFactor, project, PROJ_STATS, RATE_STATS, VACANCY_FIT } from './predictor/model';
import { CHOSEN } from './predictor/variants';
import { injuries, roster, teams, upcomingGames, InjuryEntry, ScheduledGame } from './lib/espn';
import { currentSeasonEndYear } from './lib/datasets';

const OUT_DIR = path.join(__dirname, '..', 'public', 'predictor-data');
const DAY = 86_400_000;
/** Day-To-Day players sit about this often (weights their minutes in the teammates-out math). */
const DTD_OUT_WEIGHT = 0.35;
const GAMES_PER_PLAYER = 3;

const r1 = (x: number) => Math.round(x * 10) / 10;
const r3 = (x: number) => Math.round(x * 1000) / 1000;
const mmdd = (ms: number) => new Date(ms).toISOString().slice(5, 10);
const avg = (gs: PlayerGame[], k: keyof PlayerGame['s']) => (gs.length ? gs.reduce((s, g) => s + g.s[k], 0) / gs.length : 0);
const outWeight = (st: string | null | undefined) => (st === 'Out' || st === 'Suspension' ? 1 : st === 'Day-To-Day' ? DTD_OUT_WEIGHT : 0);

function line(g: PlayerGame) {
  return { d: mmdd(g.date), opp: g.opp, home: g.home, min: Math.round(g.s.min), pts: g.s.pts, reb: g.s.reb, ast: g.s.ast, fg3m: g.s.fg3m, stl: g.s.stl, blk: g.s.blk, tov: g.s.tov };
}

async function main() {
  const season = currentSeasonEndYear();
  console.log(`season ${season}: loading box scores...`);
  const data = await loadSeasons([season - 1, season], true);
  const dataThrough = Math.max(...[...data.players.values()].flatMap((p) => p.games.filter((g) => g.season === season).map((g) => g.date)));
  const todayET = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const asOf = Date.parse(todayET + 'T00:00:00Z');
  const ctx = buildContext(data, season, asOf);

  const [schedule, teamList, injury] = await Promise.all([upcomingGames(7), teams(), injuries()]);
  console.log(`${schedule.length} upcoming games, ${injury.size} injury-report entries`);
  const nextGames = new Map<string, ScheduledGame[]>();
  for (const g of schedule) for (const t of [g.home, g.away]) (nextGames.get(t) ?? nextGames.set(t, []).get(t)!).push(g);

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const index: any = { generatedAt: new Date().toISOString(), season: `${season - 1}-${String(season).slice(2)}`, dataThrough: new Date(dataThrough).toISOString().slice(0, 10), model: CHOSEN.name, teams: [] as any[], playerCount: 0 };

  for (const team of teamList) {
    const abbr = team.abbr;
    const ros = await roster(abbr);
    const games = (nextGames.get(abbr) ?? []).slice(0, GAMES_PER_PLAYER);
    const teamGames = data.teamGames.get(abbr);
    const logs = ros.map((rp) => ({ rp, log: data.players.get(rp.id) as PlayerLog | undefined }));
    const statusOf = (id: number, fallback: string | null) => injury.get(id)?.status ?? fallback;

    // Regulars who could be missing: 20+ min over his last 10, played within 14 days, for this team.
    const regulars = logs
      .map(({ rp, log }) => {
        const cur = (log?.games ?? []).filter((g) => g.season === season);
        const last = cur.slice(-10);
        const recentMin = avg(last, 'min');
        const lastGame = cur[cur.length - 1];
        const ok = last.length >= 3 && recentMin >= 20 && lastGame && lastGame.team === abbr && lastGame.date >= asOf - 14 * DAY;
        return ok ? { id: rp.id, name: rp.name, pos: log!.pos, min: recentMin, w: outWeight(statusOf(rp.id, rp.injuryStatus)), status: statusOf(rp.id, rp.injuryStatus) } : null;
      })
      .filter((x): x is NonNullable<typeof x> => !!x);

    const players: any[] = [];
    for (const { rp, log } of logs) {
      const cur = (log?.games ?? []).filter((g) => g.season === season);
      const prev = (log?.games ?? []).filter((g) => g.season === season - 1);
      const inj: InjuryEntry | undefined = injury.get(rp.id);
      const status = inj ? { status: inj.status, detail: inj.detail, comment: inj.comment, returnDate: inj.returnDate } : rp.injuryStatus ? { status: rp.injuryStatus, detail: null, comment: null, returnDate: null } : null;
      const pos = log?.pos ?? (rp.pos === 'C' ? 'C' : /G/.test(rp.pos) ? 'G' : 'F');
      const entry: any = {
        id: rp.id, name: rp.name, pos, posRaw: rp.pos, jersey: rp.jersey, headshot: rp.headshot, team: abbr, status,
        season: cur.length ? { gp: cur.length, ...Object.fromEntries(['min', 'pts', 'reb', 'ast', 'fg3m', 'stl', 'blk', 'tov'].map((k) => [k, r1(avg(cur, k as any))])) } : null,
        lastSeason: prev.length ? { gp: prev.length, min: r1(avg(prev, 'min')), pts: r1(avg(prev, 'pts')), reb: r1(avg(prev, 'reb')), ast: r1(avg(prev, 'ast')) } : null,
        recent: cur.slice(-10).reverse().map(line),
        games: [] as any[],
      };
      if (cur.length) {
        games.forEach((sg, gi) => {
          const home = sg.home === abbr;
          const opp = home ? sg.away : sg.home;
          const date = Date.parse(sg.dayET + 'T00:00:00Z');
          // Teammates out: only for his next game (that's what the injury report is for).
          const out = gi === 0 ? regulars.filter((r) => r.id !== rp.id && r.w > 0) : [];
          const outSame = out.filter((r) => r.pos === pos).reduce((s, r) => s + r.min * r.w, 0);
          const outOther = out.filter((r) => r.pos !== pos).reduce((s, r) => s + r.min * r.w, 0);
          const prior = cur.filter((g) => g.date < date);
          const b2b = isBackToBack(prior, teamGames, date) || (gi > 0 && Date.parse(games[gi - 1].dayET + 'T00:00:00Z') === date - DAY);
          const proj = project({ pos }, prior, prev, { opp, home, date, b2b, outSameMin: outSame, outOtherMin: outOther }, ctx, CHOSEN);
          if (!proj) return;
          const vsOpp = (log?.games ?? []).filter((g) => g.opp === opp).slice(-6).reverse().map((g) => ({ ...line(g), season: g.season }));
          entry.games.push({
            date: sg.dayET, time: sg.timeET, opp, home, b2b,
            mean: Object.fromEntries(Object.entries(proj.mean).map(([k, v]) => [k, r3(v)])),
            def: Object.fromEntries(RATE_STATS.map((s) => [s, r3(defenseFactor(ctx, opp, pos, s, CHOSEN.defShrinkGames))])),
            pace: r3(paceFactor(ctx, opp)),
            // boost = vs the same game with nobody out (the fit's intercept), for the card's note.
            vacancy: out.length ? { boost: Object.fromEntries(RATE_STATS.map((k) => [k, r3((proj.factors.vacancy[k] ?? 1) / (VACANCY_FIT[k]?.[0] ?? 1) - 1)])), out: out.map((r) => ({ name: r.name, pos: r.pos, min: r1(r.min), status: r.status })) } : null,
            vsOpp,
          });
        });
      }
      entry.projMin = entry.games[0]?.mean?.min ?? 0;
      players.push(entry);
    }
    players.sort((a, b) => b.projMin - a.projMin || a.name.localeCompare(b.name));
    const file = { team: abbr, name: team.name, shortName: team.shortName, color: team.color, generatedAt: index.generatedAt, nextGames: games.map((g) => ({ date: g.dayET, time: g.timeET, opp: g.home === abbr ? g.away : g.home, home: g.home === abbr })), players };
    fs.writeFileSync(path.join(OUT_DIR, `${abbr}.json`), JSON.stringify(file));
    index.teams.push({ abbr, name: team.name, shortName: team.shortName, next: file.nextGames[0] ?? null, players: players.length });
    index.playerCount += players.length;
    const outNote = regulars.filter((r) => r.w > 0).map((r) => `${r.name} (${r.status})`).join(', ');
    console.log(`[${abbr}] ${players.length} players, next: ${file.nextGames[0] ? (file.nextGames[0].home ? 'vs ' : '@ ') + file.nextGames[0].opp + ' ' + file.nextGames[0].date : 'none'}${outNote ? ' | out: ' + outNote : ''}`);
  }
  index.teams.sort((a: any, b: any) => a.name.localeCompare(b.name));
  fs.writeFileSync(path.join(OUT_DIR, 'index.json'), JSON.stringify(index));
  console.log(`Done: ${index.playerCount} players, data through ${index.dataThrough}`);
  void PROJ_STATS;
}

main();
