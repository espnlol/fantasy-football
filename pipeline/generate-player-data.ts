/**
 * Precomputes, per rostered WR/RB/QB/TE, a real-schedule prediction for their next few actual
 * games — not the cross-team grid's hypothetical "what if they played every team" scan. This is
 * the data behind the player-centric view: pick your team, pick a player from its roster, pick
 * one of their upcoming real opponents, see one full prediction card (real per-game stat
 * projections (their range width driven by the player's own real game-to-game spread, not a fixed
 * percentage — see matchup/volatility.ts), a boom/bust volatility read replacing a plain
 * favorable/unfavorable matchup label; named comparison players who've actually faced that
 * opponent this season; injuries; and roof/stadium context, with a live forecast (lib/weather.ts)
 * for outdoor games within Open-Meteo's ~15-day horizon). Writes one JSON file per team to
 * public/player-data/.
 */
import fs from 'node:fs';
import path from 'node:path';
import { Datasets, currentSeason, currentWeek } from './lib/datasets';
import { listActiveRosterPlayers, ActiveRosterPlayer, PlayerCandidate } from './lib/players';
import { normalizeTeam } from './lib/teams';
import { upcomingGamesForTeam, UpcomingGame } from './lib/upcomingGames';
import { offenseDepthChart, DepthSlot } from './lib/depthChart';
import { forecastForGame, GameWeather } from './lib/weather';
import { analyzeWr, WrMatchupReport } from './matchup/wr';
import { analyzeRb, RbMatchupReport } from './matchup/rb';
import { analyzeQb, QbMatchupReport } from './matchup/qb';
import { analyzeTe, TeMatchupReport } from './matchup/te';
import { getInjuryStatus, applyInjuryToResult, InjuryStatus } from './matchup/injury';
import { getUsageTrend, usageTrendComponent, UsageTrend } from './matchup/usageTrend';
import { addComponent, CompositeResult } from './matchup/util';
import { seasonGameLog, caliberMetric, projectRealStats, anytimeTdChance, AnytimeTd, recentAvg } from './matchup/realStats';
import { MODEL, Pos, applyModelWeights } from './matchup/model';
import { buildProjectionContext, peerMean, ProjectionContext } from './matchup/projectionContext';
import { buildTeamRedZoneTotals, redZoneProfile, RedZoneProfile, TeamRedZoneTotals } from './matchup/redZone';
import { applyTeamVacancies } from './matchup/applyVacancies';
import { comparisonPlayersVsOpponent, ComparisonPlayer } from './matchup/comparisonPlayers';
import { buildVolatilityContext, volatilityRead, VolatilityContext, VolatilityRead } from './matchup/volatility';
import { writeLeaders } from './build-leaders';

const OUT_DIR = path.join(__dirname, '..', 'public', 'player-data');
const TRACKED_POSITIONS = ['WR', 'RB', 'QB', 'TE'];
const MAX_UPCOMING_GAMES = 3;
const MIN_SEASON_GAMES = 3;

type FullReport = WrMatchupReport | RbMatchupReport | QbMatchupReport | TeMatchupReport;

async function analyzeFor(player: PlayerCandidate, opponent: string, season: number, week: number): Promise<FullReport> {
  if (player.position === 'WR') return analyzeWr(player.gsisId, player.name, player.team, opponent, season, week);
  if (player.position === 'RB') return analyzeRb(player.gsisId, player.name, player.team, opponent, season, week);
  if (player.position === 'QB') return analyzeQb(player.gsisId, player.name, player.team, opponent, season, week);
  return analyzeTe(player.gsisId, player.name, player.team, opponent, season, week);
}

interface GameCard extends Omit<FullReport, 'recommendation'> {
  week: number;
  homeAway: 'home' | 'away';
  gameDate: string | null;
  gameTime: string | null;
  roof: string | null;
  stadium: string | null;
  weather: GameWeather | null;
  injuryStatus: InjuryStatus | null;
  /** recommendation before the injury component is applied (matchup components + usage trend,
   * computed once) — not rendered anywhere; lets update-injuries.ts redo just the injury-adjusted
   * recommendation/projections on a fresh injury check without rerunning the full per-game
   * analysis (matchup components, comparison players, volatility, weather). */
  baseRecommendation: CompositeResult;
  volatility: VolatilityRead;
  recommendation: CompositeResult;
  projections: ReturnType<typeof projectRealStats>;
  /** WR/TE/RB: chance of scoring at least one TD. */
  anytimeTd: AnytimeTd | null;
  /** Set on the next game when a teammate's absence shifts work to this player. */
  vacancy?: { note: string; carries: number | null; attempts: number | null } | null;
  comparisonPlayers: ComparisonPlayer[];
}

interface PlayerEntry {
  player: Pick<PlayerCandidate, 'gsisId' | 'name' | 'position' | 'team'>;
  depthChart: DepthSlot | null;
  /** On injured reserve but designated to return — only plays if activated this week. */
  designatedToReturn: boolean;
  /** Set when the depth chart has him as the starter but his season numbers come mostly from a
   * smaller role (a backup QB who just took over) — his projections will run low. */
  newRole: string | null;
  /** Share of his team's red-zone looks, season and last 4 games, with his rank at the position. */
  redZone: RedZoneProfile;
  upcomingGames: GameCard[];
}

async function buildPlayerEntry(
  player: ActiveRosterPlayer,
  season: number,
  currentWk: number,
  depthChart: Map<string, Map<string, DepthSlot>>,
  volatilityCtx: VolatilityContext,
  projCtx: ProjectionContext,
  rzTotals: TeamRedZoneTotals,
): Promise<PlayerEntry | null> {
  const upcoming = await upcomingGamesForTeam(player.team, season, MAX_UPCOMING_GAMES);
  if (upcoming.length === 0) return null;

  const seasonGames = await seasonGameLog(player.gsisId, season);
  if (seasonGames.length < MIN_SEASON_GAMES) return null; // excludes zero-usage bench players from the roster list — a prediction needs a real sample to predict from

  const [injury, usageTrend] = await Promise.all([
    // The report for this team's NEXT game's week (a team that played Thursday is already on the
    // following week), not the league-wide current week.
    getInjuryStatus(player.gsisId, player.team, season, upcoming[0].week),
    player.position === 'QB' ? Promise.resolve(null as UsageTrend | null) : getUsageTrend(player.gsisId, player.team, season),
  ]);
  const myCaliber = caliberMetric(player.position as 'WR' | 'RB' | 'QB' | 'TE', seasonGames);

  const games: GameCard[] = [];
  for (const game of upcoming) {
    const report = await analyzeFor(player, game.opponent, season, game.week);
    const pos = player.position as Pos;
    const withUsage = usageTrend ? addComponent(report.recommendation, usageTrendComponent(usageTrend)) : report.recommendation;
    const baseRecommendation = applyModelWeights(withUsage, pos, MODEL, projCtx.defense[pos].has(game.opponent));
    const recommendation = applyInjuryToResult(baseRecommendation, injury);
    const modelOpts = { ctx: projCtx, params: MODEL, opponent: game.opponent };

    const comparisonPlayers = await comparisonPlayersVsOpponent(
      player.position as 'WR' | 'RB' | 'QB' | 'TE',
      game.opponent,
      season,
      player.gsisId,
      myCaliber,
    );

    const isOutdoors = game.roof === 'outdoors' || game.roof === 'open';
    const hostTeam = game.homeAway === 'home' ? player.team : game.opponent;
    const weather =
      isOutdoors && game.gameDate ? await forecastForGame(hostTeam, game.gameDate, game.gameTime) : null;

    const volatility = volatilityRead(volatilityCtx, player.gsisId, player.position as 'WR' | 'RB' | 'QB' | 'TE', game.opponent);

    const { recommendation: _drop, ...reportRest } = report as FullReport & { recommendation: CompositeResult };
    games.push({
      ...reportRest,
      week: game.week,
      homeAway: game.homeAway,
      gameDate: game.gameDate,
      gameTime: game.gameTime,
      roof: game.roof,
      stadium: game.stadium,
      weather,
      injuryStatus: injury,
      baseRecommendation,
      volatility,
      recommendation,
      projections: projectRealStats(pos, seasonGames, recommendation.score, weather, modelOpts),
      anytimeTd: anytimeTdChance(pos, seasonGames, recommendation.score, modelOpts),
      comparisonPlayers,
    });
  }

  const depthSlot = depthChart.get(normalizeTeam(player.team))?.get(player.gsisId) ?? null;
  const newRole = depthSlot && depthSlot.rank === 1 ? newRoleNote(player.position as Pos, seasonGames, projCtx) : null;

  return {
    player: { gsisId: player.gsisId, name: player.name, position: player.position, team: player.team },
    depthChart: depthSlot,
    designatedToReturn: player.designatedToReturn,
    newRole,
    redZone: redZoneProfile(seasonGames, rzTotals, player.position),
    upcomingGames: games,
  };
}

/** The red-zone share that matters at each position: receivers' share of red-zone targets,
 * running backs' share of all red-zone looks, quarterbacks' share of red-zone carries. */
function headlineRedZoneShare(pos: string): (w: RedZoneProfile['season']) => number | null {
  if (pos === 'WR' || pos === 'TE') return (w) => w.targetShare;
  if (pos === 'QB') return (w) => w.carryShare;
  return (w) => w.share;
}

/** A depth-chart starter whose own volume is under half a typical regular's at the position. */
function newRoleNote(pos: Pos, games: Awaited<ReturnType<typeof seasonGameLog>>, ctx: ProjectionContext): string | null {
  const vol = pos === 'QB' ? { label: 'pass attempts', pick: (g: (typeof games)[number]) => g.statline.attempts }
    : pos === 'RB' ? { label: 'carries', pick: (g: (typeof games)[number]) => g.statline.carries }
    : { label: 'targets', pick: (g: (typeof games)[number]) => g.statline.targets };
  const mine = recentAvg(games, vol.pick);
  const typical = peerMean(ctx, pos, `vol|${vol.label}`, (g) => recentAvg(g, vol.pick));
  if (typical <= 0 || mine >= typical * 0.5) return null;
  return `Listed as the starter, but averaging ${mine} ${vol.label}/gm vs ~${Math.round(typical)} for a regular ${pos} — these numbers come from a smaller role and will run low.`;
}

async function main(): Promise<void> {
  const season = currentSeason();
  const { rows: games } = await Datasets.games();
  const currentWk = currentWeek(games, season);
  console.log(`Generating player-centric prediction data for the ${season} season (as of week ${currentWk})...`);

  fs.mkdirSync(OUT_DIR, { recursive: true });

  const depthChart = await offenseDepthChart(season);
  const volatilityCtx = await buildVolatilityContext(season);
  const projCtx = await buildProjectionContext(season);
  const rzTotals = await buildTeamRedZoneTotals(season);
  const players = await listActiveRosterPlayers(season, TRACKED_POSITIONS);
  const teams = [...new Set(players.map((p) => normalizeTeam(p.team)))].sort();
  console.log(`${players.length} players, ${teams.length} teams.`);

  const byTeam = new Map<string, PlayerEntry[]>(teams.map((t) => [t, []]));

  let failed = 0;
  let excluded = 0;
  for (const [i, player] of players.entries()) {
    process.stdout.write(`\r[${i + 1}/${players.length}] ${player.name.padEnd(28)}`);
    try {
      const entry = await buildPlayerEntry(player, season, currentWk, depthChart, volatilityCtx, projCtx, rzTotals);
      if (!entry) {
        excluded++;
        continue;
      }
      byTeam.get(normalizeTeam(player.team))!.push(entry);
    } catch (err) {
      failed++;
      console.error(`\nFailed for ${player.name} (${player.gsisId}): ${(err as Error).message}`);
    }
  }
  process.stdout.write('\n');

  // Teammates ruled out this week: shift their workload to the players left (vacancy.ts).
  for (const [team, entries] of byTeam) {
    const changed = await applyTeamVacancies(entries, season, projCtx);
    changed.forEach((c) => console.log(`[${team}] ${c}`));
  }

  // League-wide red-zone leaderboard: every active-roster WR/RB/QB/TE with a red-zone look this
  // season — not only the players with a full prediction card (those need 3+ games). Ranked within
  // position by the share that matters there; card players get their league-wide rank.
  const allEntries = [...byTeam.values()].flat();
  const cardIds = new Set(allEntries.map((e) => e.player.gsisId));
  type BoardRow = { gsisId: string; name: string; position: string; team: string; depth: string | null; hasCard: boolean; redZone: RedZoneProfile };
  const board: BoardRow[] = allEntries.map((e) => ({
    gsisId: e.player.gsisId,
    name: e.player.name,
    position: e.player.position,
    team: normalizeTeam(e.player.team),
    depth: e.depthChart ? `${e.depthChart.posAbb}${e.depthChart.rank}` : null,
    hasCard: true,
    redZone: e.redZone,
  }));
  for (const p of players) {
    if (cardIds.has(p.gsisId)) continue;
    const games = await seasonGameLog(p.gsisId, season);
    if (games.length === 0) continue;
    const rz = redZoneProfile(games, rzTotals, p.position);
    if (rz.season.targets + rz.season.carries === 0) continue;
    const slot = depthChart.get(normalizeTeam(p.team))?.get(p.gsisId);
    board.push({ gsisId: p.gsisId, name: p.name, position: p.position, team: normalizeTeam(p.team), depth: slot ? `${slot.posAbb}${slot.rank}` : null, hasCard: false, redZone: rz });
  }
  for (const pos of TRACKED_POSITIONS) {
    const metric = headlineRedZoneShare(pos);
    const ranked = board
      .filter((r) => r.position === pos && metric(r.redZone.season) != null)
      .sort((a, b) => (metric(b.redZone.season) ?? 0) - (metric(a.redZone.season) ?? 0));
    ranked.forEach((r, i) => {
      r.redZone.positionRank = i + 1;
      r.redZone.positionCount = ranked.length;
    });
  }
  const leaderboard = board
    .filter((r) => r.redZone.season.share != null)
    .map(({ redZone, ...rest }) => ({ ...rest, ...redZone }))
    .sort((a, b) => (b.season.share ?? 0) - (a.season.share ?? 0));
  fs.writeFileSync(
    path.join(OUT_DIR, 'redzone.json'),
    JSON.stringify({ season, generatedAt: new Date().toISOString(), scope: 'league', players: leaderboard }),
  );

  let totalBytes = 0;
  const teamNextGame: Record<string, { opponent: string; week: number; homeAway: 'home' | 'away'; gameDate: string | null }> = {};
  for (const [team, entries] of byTeam) {
    entries.sort((a, b) => a.player.name.localeCompare(b.player.name));
    const json = JSON.stringify(entries);
    totalBytes += json.length;
    fs.writeFileSync(path.join(OUT_DIR, `${team}.json`), json);

    // Every player on a team shares the same next game, so any one roster entry's first upcoming
    // game tells you the team's — used to label "(vs OPP)" on a team dropdown without a separate
    // fetch per team.
    const firstGame = entries[0]?.upcomingGames[0];
    if (firstGame) {
      teamNextGame[team] = {
        opponent: firstGame.opponent,
        week: firstGame.week,
        homeAway: firstGame.homeAway,
        gameDate: firstGame.gameDate,
      };
    }
  }

  const index = {
    season,
    week: currentWk,
    generatedAt: new Date().toISOString(),
    teams,
    teamNextGame,
    playerCount: players.length,
    failed,
    excluded,
  };
  fs.writeFileSync(path.join(OUT_DIR, 'index.json'), JSON.stringify(index));
  const leaderCount = writeLeaders(OUT_DIR);
  console.log(`leaders.json: ${leaderCount} players`);

  console.log(
    `Done: ${players.length - failed - excluded}/${players.length} players (${excluded} excluded: no games left or too few games played, ${failed} failed). Wrote ${teams.length} team files (${(totalBytes / 1024 / 1024).toFixed(1)} MB total) to ${OUT_DIR}`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
