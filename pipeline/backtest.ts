/**
 * Backtest: replays the player-centric projection model against games already played this season.
 *
 * For each target week W, every weekly dataset is cut off to what was known BEFORE week W kicked off
 * (this season's rows from week W onward are hidden), then the exact same analysis + projection code
 * the live pipeline uses runs for every WR/RB/QB/TE who actually played in week W (with at least 3
 * prior games), and the projection is stored next to what really happened.
 *
 * Not tested here: weather (nflverse leaves temp/wind blank for recent seasons, and the live forecast
 * API isn't reachable from every environment) and the similar-caliber comparison table (display only).
 *
 * Usage: npx tsx pipeline/backtest.ts <out.jsonl> [firstWeek=5] [lastWeek=current]
 * Score the output with: npx tsx pipeline/backtest-report.ts <out.jsonl>
 */
import fs from 'node:fs';
import { Datasets, currentSeason, currentWeek } from './lib/datasets';
import { num } from './lib/csv';
import { normalizeTeam } from './lib/teams';
import { isDivisionGame } from './lib/divisions';
import { clearSnapLeaderCache, clearDepthChartCache } from './lib/players';
import { clearAllowedCache } from './matchup/opponentAllowed';
import { clearOlineCache } from './matchup/oline';
import { clearPassRushCache } from './matchup/passRush';
import { clearCoverageCache } from './matchup/coverage';
import { clearDropbacksCache } from './matchup/dropbacks';
import { analyzeWr } from './matchup/wr';
import { analyzeRb } from './matchup/rb';
import { analyzeQb } from './matchup/qb';
import { analyzeTe } from './matchup/te';
import { getInjuryStatus, applyInjuryToResult } from './matchup/injury';
import { getUsageTrend, usageTrendComponent } from './matchup/usageTrend';
import { addComponent, CompositeResult } from './matchup/util';
import { seasonGameLog, projectRealStats, anytimeTdChance } from './matchup/realStats';
import { LEGACY_MODEL, MODEL, TUNED_BASE, VOLUME_MODEL, ModelParams, applyModelWeights, componentKind, isRegular } from './matchup/model';
import { buildProjectionContext } from './matchup/projectionContext';
import { buildLeagueContext, gameContextFor } from './matchup/gameContext';
import { idCrosswalk, getTopSnapPlayers } from './lib/players';

/** Model settings scored side by side on the same player-games. LEGACY = before the backtest. */
const VARIANTS: ModelParams[] = [
  LEGACY_MODEL,
  { ...TUNED_BASE, name: 'tuned' },
  { ...TUNED_BASE, name: 'tuned+defense', defenseStrength: 0.5 },
  { ...TUNED_BASE, name: 'tuned+defense(full)', defenseStrength: 1 },
  { ...TUNED_BASE, name: 'tuned+defense(replaces fantasy-pts defense)', defenseStrength: 0.5, defenseReplacesOppThis: true },
  VOLUME_MODEL,
  { ...TUNED_BASE, name: 'tuned+defense+volume', defenseStrength: 0.5, volumeRecYards: true },
  { ...TUNED_BASE, name: 'tuned+defense(replaces)+volume', defenseStrength: 0.5, volumeRecYards: true, defenseReplacesOppThis: true },
  MODEL,
];

type Pos = 'WR' | 'RB' | 'QB' | 'TE';
const TRACKED: Pos[] = ['WR', 'RB', 'QB', 'TE'];
const MIN_PRIOR_GAMES = 3;

const SEASON = currentSeason();
let cutoffWeek = 99;
let cutoffDate = '9999-12-31';

// ---- point-in-time view of every weekly dataset the analyzers read ----
const orig = {
  playerStats: Datasets.playerStats,
  snapCounts: Datasets.snapCounts,
  advWeekDef: Datasets.advWeekDef,
  advWeekPass: Datasets.advWeekPass,
  depthCharts: Datasets.depthCharts,
};
const memo = new Map<string, unknown>();
function hideFuture<T extends { rows: Record<string, string>[] }>(loaded: T, season: number | null): T {
  return {
    ...loaded,
    rows: loaded.rows.filter((r) => {
      const s = season ?? Number(r.season);
      return !(s === SEASON && Number(r.week) >= cutoffWeek);
    }),
  };
}
async function memoized<T>(key: string, make: () => Promise<T>): Promise<T> {
  const k = `${cutoffWeek}|${key}`;
  if (!memo.has(k)) memo.set(k, await make());
  return memo.get(k) as T;
}
Datasets.playerStats = (force = false) => memoized('ps', async () => hideFuture(await orig.playerStats(force), null));
Datasets.snapCounts = (season: number, force = false) =>
  memoized(`snap${season}`, async () => hideFuture(await orig.snapCounts(season, force), season));
Datasets.advWeekDef = (season: number, force = false) =>
  memoized(`def${season}`, async () => hideFuture(await orig.advWeekDef(season, force), season));
Datasets.advWeekPass = (season: number, force = false) =>
  memoized(`pass${season}`, async () => hideFuture(await orig.advWeekPass(season, force), season));
Datasets.depthCharts = (season: number, force = false) =>
  memoized(`depth${season}`, async () => {
    const l = await orig.depthCharts(season, force);
    if (season !== SEASON) return l;
    return { ...l, rows: l.rows.filter((r) => r.dt < cutoffDate) };
  });

function clearAllCaches(): void {
  clearAllowedCache();
  clearOlineCache();
  clearPassRushCache();
  clearCoverageCache();
  clearDropbacksCache();
  clearSnapLeaderCache();
  clearDepthChartCache();
}


function analyze(pos: Pos, gsisId: string, name: string, team: string, opp: string, week: number) {
  if (pos === 'WR') return analyzeWr(gsisId, name, team, opp, SEASON, week);
  if (pos === 'RB') return analyzeRb(gsisId, name, team, opp, SEASON, week);
  if (pos === 'QB') return analyzeQb(gsisId, name, team, opp, SEASON, week);
  return analyzeTe(gsisId, name, team, opp, SEASON, week);
}

function actualFromRow(row: Record<string, string>) {
  const n = (k: string) => num(row, k) ?? 0;
  return {
    receptions: n('receptions'),
    targets: n('targets'),
    recYards: n('receiving_yards'),
    recTd: n('receiving_tds'),
    carries: n('carries'),
    rushYards: n('rushing_yards'),
    rushTd: n('rushing_tds'),
    totalTd: n('rushing_tds') + n('receiving_tds'),
    rzTargets: n('rz_targets'),
    rzCarries: n('rz_carries'),
    completions: n('completions'),
    longestRec: n('longest_rec'),
    longestRush: n('longest_rush'),
    longestPass: n('longest_pass'),
    rushRecYards: n('rushing_yards') + n('receiving_yards'),
    passRushYards: n('passing_yards') + n('rushing_yards'),
    attempts: n('attempts'),
    passYards: n('passing_yards'),
    passTd: n('passing_tds'),
    interceptions: n('interceptions'),
    ppr: n('fantasy_points_ppr'),
  };
}

async function main(): Promise<void> {
  const outPath = process.argv[2];
  if (!outPath) throw new Error('usage: backtest.ts <out.jsonl> [firstWeek] [lastWeek]');
  const { rows: games } = await Datasets.games();
  const firstWeek = Number(process.argv[3] ?? 5);
  const lastWeek = Number(process.argv[4] ?? currentWeek(games, SEASON));
  const out = fs.createWriteStream(outPath);

  const full = await orig.playerStats();
  let written = 0;

  for (let week = firstWeek; week <= lastWeek; week++) {
    const weekGames = games.filter((g) => Number(g.season) === SEASON && g.game_type === 'REG' && Number(g.week) === week);
    if (weekGames.length === 0) continue;
    cutoffWeek = week;
    cutoffDate = weekGames.map((g) => g.gameday).sort()[0] ?? '9999-12-31';
    clearAllCaches();
    const ctx = await buildProjectionContext(SEASON);
    const league = await buildLeagueContext(SEASON, week);
    const { rows: injuryRows } = await Datasets.injuries(SEASON);
    const crosswalk = await idCrosswalk();

    // Starting QB missed this game (post-hoc, like the vacancy study): a regular passer for the team
    // in earlier weeks who played one of the team's last two games but has no line this week.
    const qbOutTeams = new Set<string>();
    const priorRows = full.rows.filter((r) => Number(r.season) === SEASON && Number(r.week) < week && r.position === 'QB');
    const thisWeekIds = new Set(full.rows.filter((r) => Number(r.season) === SEASON && Number(r.week) === week).map((r) => r.player_id));
    const qbAgg = new Map<string, { team: string; att: number; games: number; lastWeek: number }>();
    for (const r of priorRows) {
      const k = `${r.player_id}|${normalizeTeam(r.recent_team)}`;
      const e = qbAgg.get(k) ?? { team: normalizeTeam(r.recent_team), att: 0, games: 0, lastWeek: 0 };
      e.att += num(r, 'attempts') ?? 0;
      e.games++;
      e.lastWeek = Math.max(e.lastWeek, Number(r.week));
      qbAgg.set(k, e);
    }
    for (const [k, e] of qbAgg) {
      const id = k.split('|')[0];
      if (e.games >= 3 && e.att / e.games >= 15 && e.lastWeek >= week - 2 && !thisWeekIds.has(id)) qbOutTeams.add(e.team);
    }
    // Opponent's top cornerback (most defensive snaps in earlier weeks) on this week's report as Out/Doubtful.
    const topCbOut = new Map<string, boolean>();
    const cbOutFor = async (team: string) => {
      if (topCbOut.has(team)) return topCbOut.get(team)!;
      const [cb] = await getTopSnapPlayers(team, SEASON, 'CB', 'defense_snaps', 1);
      const gsis = cb ? crosswalk.byPfrId.get(cb.pfrPlayerId)?.gsis_id : undefined;
      const out = !!gsis && injuryRows.some((r) => r.gsis_id === gsis && Number(r.week) === week && ['Out', 'Doubtful'].includes(r.report_status));
      topCbOut.set(team, out);
      return out;
    };

    const played = full.rows.filter(
      (r) => Number(r.season) === SEASON && Number(r.week) === week && TRACKED.includes(r.position as Pos),
    );
    let weekCount = 0;
    for (const row of played) {
      const pos = row.position as Pos;
      const gsisId = row.player_id;
      const team = normalizeTeam(row.recent_team);
      const opp = normalizeTeam(row.opponent_team);
      const prior = await seasonGameLog(gsisId, SEASON); // already cut off to weeks < `week`
      if (prior.length < MIN_PRIOR_GAMES) continue;
      try {
        const report = await analyze(pos, gsisId, row.player_display_name, team, opp, week);
        const usage = pos === 'QB' ? null : await getUsageTrend(gsisId, team, SEASON);
        const base: CompositeResult = usage ? addComponent(report.recommendation, usageTrendComponent(usage)) : report.recommendation;
        const injury = await getInjuryStatus(gsisId, team, SEASON, week);
        const rec = applyInjuryToResult(base, injury);
        const projections = projectRealStats(pos, prior, rec.score, null);
        const own = report.ownHistoryVsOpponent.summary;
        const hasDefense = ctx.defense[pos].has(opp);
        const gameCtx = gameContextFor(league, team, opp, pos !== 'QB' && qbOutTeams.has(team), await cbOutFor(opp));
        const variants: Record<string, unknown> = {};
        for (const v of VARIANTS) {
          const vRec = applyInjuryToResult(applyModelWeights(base, pos, v, hasDefense), injury);
          const opts = { ctx, params: v, opponent: opp, qbOut: gameCtx.qbOut ? 1 : 0 };
          const vProj = projectRealStats(pos, prior, vRec.score, null, opts);
          variants[v.name] = {
            score: vRec.score,
            mid: Object.fromEntries(vProj.map((p) => [p.stat, p.mid])),
            typical: Object.fromEntries(vProj.filter((p) => p.typical != null).map((p) => [p.stat, p.typical])),
          };
        }
        const tdChance = Object.fromEntries(
          (['rate', 'redZone', 'blend'] as const).map((m) => [m, anytimeTdChance(pos, prior, rec.score, { ctx, params: { ...MODEL, tdModel: m }, opponent: opp })?.pct ?? null]),
        );
        const game = weekGames.find((g) => normalizeTeam(g.home_team) === team || normalizeTeam(g.away_team) === team);
        const home = game ? normalizeTeam(game.home_team) === team : null;
        const rest = game ? Number(home ? game.home_rest : game.away_rest) || null : null;
        out.write(
          JSON.stringify({
            week,
            gsisId,
            name: row.player_display_name,
            pos,
            team,
            opp,
            division: isDivisionGame(team, opp),
            injury: injury?.status ?? null,
            score: rec.score,
            components: rec.components.map((c) => ({ kind: componentKind(c), pct: c.percentile, weight: c.weight, n: c.sampleSize ?? null })),
            ownCareerVsOpp: { games: own.games, avgPpr: own.avgPpr },
            projections: projections.map((p) => ({ stat: p.stat, baseline: p.baseline, midBaseline: p.midBaseline, mid: p.mid, low: p.low, high: p.high, spread: p.spread })),
            regular: isRegular(pos, prior),
            home,
            rest,
            context: gameCtx,
            variants,
            tdChance,
            prior: prior.map((g) => ({ week: g.week, ...g.statline, totalTd: g.statline.rushTd + g.statline.recTd, ppr: g.pprPoints })),
            actual: actualFromRow(row),
          }) + '\n',
        );
        written++;
        weekCount++;
      } catch (err) {
        console.error(`week ${week} ${row.player_display_name}: ${(err as Error).message}`);
      }
    }
    console.log(`week ${week}: ${weekCount} player-games`);
  }
  out.end();
  console.log(`Wrote ${written} rows to ${outPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
