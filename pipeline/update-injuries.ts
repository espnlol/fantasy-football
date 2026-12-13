/**
 * Fast, on-demand refresh of just the injury-affected parts of the already-generated player data:
 * injury status, the injury-adjusted recommendation, and the projections that depend on it. Skips
 * the expensive per-game analysis (matchup components, comparison players, volatility, weather) by
 * reusing `baseRecommendation` (pre-injury, post-usage-trend) that generate-player-data.ts already
 * stores on every GameCard — so this runs in seconds, not minutes, for "just recheck injuries and
 * update the predictions" without re-running the full pipeline for all ~964 players.
 *
 * Run this against the SAME public/player-data/*.json that's about to be (or was just) published —
 * it patches those files in place. Pair with a republish of the same files afterward.
 */
import fs from 'node:fs';
import path from 'node:path';
import { currentSeason, currentWeek, Datasets } from './lib/datasets';
import { getInjuryStatus, applyInjuryToResult, InjuryStatus } from './matchup/injury';
import { seasonGameLog, projectRealStats, anytimeTdChance } from './matchup/realStats';
import { MODEL } from './matchup/model';
import { buildProjectionContext } from './matchup/projectionContext';
import { applyTeamVacancies } from './matchup/applyVacancies';
import { CompositeResult } from './matchup/util';
import { GameWeather } from './lib/weather';
import { isTeamFile, writeLeaders } from './build-leaders';

const DATA_DIR = path.join(__dirname, '..', 'public', 'player-data');

interface GameCardLike {
  week: number;
  opponent: string;
  anytimeTd?: unknown;
  weather: GameWeather | null;
  injuryStatus: InjuryStatus | null;
  baseRecommendation: CompositeResult;
  recommendation: CompositeResult;
  projections: unknown;
  [key: string]: unknown;
}

interface PlayerEntryLike {
  player: { gsisId: string; name: string; position: 'WR' | 'RB' | 'QB' | 'TE'; team: string };
  upcomingGames: GameCardLike[];
  [key: string]: unknown;
}

function injuryKey(injury: InjuryStatus | null): string {
  return injury ? `${injury.status}|${injury.asOfWeek}|${injury.primaryInjury ?? ''}` : 'Healthy';
}

async function main(): Promise<void> {
  const season = currentSeason();
  const { rows: games } = await Datasets.games();
  const currentWk = currentWeek(games, season);
  console.log(`Refreshing injury statuses for the ${season} season (as of week ${currentWk})...`);

  const projCtx = await buildProjectionContext(season);
  // Team files only (index.json, redzone.json and leaders.json are not lists of players).
  const files = fs.readdirSync(DATA_DIR).filter(isTeamFile);
  let checked = 0;
  let changed = 0;
  const changeLines: string[] = [];

  for (const file of files) {
    const filePath = path.join(DATA_DIR, file);
    const entries: PlayerEntryLike[] = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    let fileChanged = false;

    for (const entry of entries) {
      // Same report the full pipeline reads: this team's latest one as of the player's next game.
      const nextWeek = entry.upcomingGames[0]?.week ?? currentWk;
      const freshInjury = await getInjuryStatus(entry.player.gsisId, entry.player.team, season, nextWeek, true);
      let seasonGamesCache: Awaited<ReturnType<typeof seasonGameLog>> | null = null;

      for (const game of entry.upcomingGames) {
        checked++;
        if (injuryKey(game.injuryStatus) === injuryKey(freshInjury)) continue;

        changed++;
        fileChanged = true;
        changeLines.push(
          `${entry.player.name} (${entry.player.team} ${entry.player.position}): ${game.injuryStatus ? game.injuryStatus.status : 'Healthy'} -> ${freshInjury ? freshInjury.status : 'Healthy'}`,
        );

        if (!seasonGamesCache) seasonGamesCache = await seasonGameLog(entry.player.gsisId, season);

        const recommendation = applyInjuryToResult(game.baseRecommendation, freshInjury);
        game.injuryStatus = freshInjury;
        game.recommendation = recommendation;
        // Keep the forecast-based passing/receiving adjustment the full pipeline applied — dropping
        // `weather` here silently undid it on every injury refresh.
        const modelOpts = { ctx: projCtx, params: MODEL, opponent: game.opponent };
        game.projections = projectRealStats(entry.player.position, seasonGamesCache, recommendation.score, game.weather, modelOpts);
        game.anytimeTd = anytimeTdChance(entry.player.position, seasonGamesCache, recommendation.score, modelOpts);
      }
    }

    // Re-run teammate-out boosts for every team: a status change on one player moves work to (or
    // back from) his teammates.
    const vacancyChanges = await applyTeamVacancies(entries as never, season, projCtx);
    if (vacancyChanges.length) {
      fileChanged = true;
      vacancyChanges.forEach((c) => changeLines.push(`  ${file.replace('.json', '')} ${c}`));
    }
    if (fileChanged) fs.writeFileSync(filePath, JSON.stringify(entries));
  }

  writeLeaders(DATA_DIR);
  console.log(`Checked ${checked} upcoming game cards. ${changed} injury status change(s):`);
  if (changeLines.length === 0) console.log('  (none — injury reports unchanged since the last check)');
  changeLines.forEach((line) => console.log(`  ${line}`));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
