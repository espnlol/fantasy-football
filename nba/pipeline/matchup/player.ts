import { PlayerCandidate } from '../lib/players';
import { playerGameLog, summarizeGames, GameLine, HistorySummary } from './history';
import { teamProfilesForSeason, TeamProfile } from './teamProfiles';
import { tierVsOpponent, TierComparison } from './caliberTier';
import { ScoreComponent, buildVerdict, compositePercentile, MatchupVerdict, projectStat } from './util';
import { round2 } from '../lib/stats';

export interface PlayerMatchupReport {
  player: PlayerCandidate;
  opponent: string;
  season: number;
  seasonSummary: HistorySummary;
  recentForm: HistorySummary;
  ownHistoryVsOpponent: { summary: HistorySummary; games: GameLine[] };
  opponentAllowed: TeamProfile['allowedToGuards'];
  opponentPace: { estimate: number; percentile: number };
  tierComparison: TierComparison | null;
  verdict: MatchupVerdict;
}

const RECENT_FORM_GAMES = 5;
const HISTORY_SEASONS_BACK = 1; // current season + 1 prior

/**
 * The opponent-matchup-quality analysis itself, independent of whether `opponent` is a real
 * scheduled game — this is exactly what the cross-team grid needs (every team, not just one
 * real upcoming game). `precomputedGameLogs` lets the grid generator fetch a player's own game
 * log once and reuse it across all 29 opponent calls instead of re-scanning the season 29x.
 */
export async function buildPlayerMatchupCore(
  player: PlayerCandidate,
  opponent: string,
  season: number,
  precomputedGameLogs?: { thisSeasonGames: GameLine[]; historyGames: GameLine[] },
): Promise<PlayerMatchupReport> {
  const seasons = [season, season - HISTORY_SEASONS_BACK];

  const [thisSeasonGames, historyGames, teamProfiles, tierComparison] = await Promise.all([
    precomputedGameLogs ? precomputedGameLogs.thisSeasonGames : playerGameLog(player.athleteId, [season]),
    precomputedGameLogs ? precomputedGameLogs.historyGames : playerGameLog(player.athleteId, seasons),
    teamProfilesForSeason(season),
    tierVsOpponent(player.athleteId, player.positionGroup, opponent, season),
  ]);

  const seasonSummary = summarizeGames(thisSeasonGames);
  const recentGames = thisSeasonGames.slice(-RECENT_FORM_GAMES);
  const recentForm = summarizeGames(recentGames);
  const gamesVsOpponent = historyGames.filter((g) => g.opponent === opponent);
  const historySummary = summarizeGames(gamesVsOpponent);

  const opponentProfile = teamProfiles.get(opponent);
  const allowed =
    player.positionGroup === 'G' ? opponentProfile?.allowedToGuards : player.positionGroup === 'C' ? opponentProfile?.allowedToCenters : opponentProfile?.allowedToForwards;
  const posLabel = player.positionGroup === 'G' ? 'guards' : player.positionGroup === 'C' ? 'centers' : 'forwards';

  const components: ScoreComponent[] = [];

  if (allowed && opponentProfile) {
    components.push({
      label: `${opponent} allowed to ${posLabel} this season`,
      percentile: allowed.pointsPercentile,
      weight: 3,
      detail: `${allowed.pointsPerGame} pts/gm allowed to opposing ${posLabel} (${allowed.reboundsPerGame} reb, ${allowed.assistsPerGame} ast), over ${opponentProfile.gamesPlayed} game(s) this season.`,
    });
  }

  if (historySummary.games > 0 && seasonSummary.pointsPerGame > 0) {
    const ratio = historySummary.pointsPerGame / seasonSummary.pointsPerGame;
    components.push({
      label: `${player.name} vs ${opponent} — career`,
      percentile: round2(clampPercentile(50 + (ratio - 1) * 50)),
      weight: 2,
      detail: `${historySummary.pointsPerGame} pts/gm across ${historySummary.games} career game(s) vs this opponent (season average: ${seasonSummary.pointsPerGame} pts/gm).`,
      sampleSize: historySummary.games,
    });
  }

  if (tierComparison && tierComparison.pointsPerGameVsOpponent != null) {
    components.push({
      label: `Similar-caliber ${posLabel} vs ${opponent}`,
      percentile: round2(clampPercentile(50 + (tierComparison.pointsPerGameVsOpponent / (tierComparison.leagueWidePointsPerGame || 1) - 1) * 50)),
      weight: 2,
      detail: `${player.name}'s tier (${tierComparison.tier}, ${tierComparison.playersInTier} qualifying players) has averaged ${tierComparison.pointsPerGameVsOpponent} pts/gm against ${opponent} this season (n=${tierComparison.gamesVsOpponentSample} games), vs. ${tierComparison.leagueWidePointsPerGame} pts/gm league-wide for that tier.`,
      sampleSize: tierComparison.gamesVsOpponentSample,
    });
  }

  if (recentForm.games >= 3 && seasonSummary.pointsPerGame > 0) {
    const ratio = recentForm.pointsPerGame / seasonSummary.pointsPerGame;
    components.push({
      label: 'Recent form',
      percentile: round2(clampPercentile(50 + (ratio - 1) * 50)),
      weight: 1,
      detail: `${recentForm.pointsPerGame} pts/gm over the last ${recentForm.games} game(s) vs. ${seasonSummary.pointsPerGame} pts/gm on the season. A proxy for role/health change, not a report of one.`,
    });
  }

  if (opponentProfile) {
    components.push({
      label: `${opponent}'s pace`,
      percentile: opponentProfile.pacePercentile,
      weight: 1,
      detail: `~${opponentProfile.paceEstimate} estimated possessions/gm (league percentile ${Math.round(opponentProfile.pacePercentile)}). A faster-paced opponent means more possessions, and more counting-stat opportunity, for everyone on the floor.`,
    });
  }

  const compositePct = compositePercentile(components);
  const verdict = buildVerdict(components, [
    projectStat('points', 'Points', seasonSummary.pointsPerGame, compositePct),
    projectStat('rebounds', 'Rebounds', seasonSummary.reboundsPerGame, compositePct),
    projectStat('assists', 'Assists', seasonSummary.assistsPerGame, compositePct),
  ]);

  return {
    player,
    opponent,
    season,
    seasonSummary,
    recentForm,
    ownHistoryVsOpponent: { summary: historySummary, games: gamesVsOpponent },
    opponentAllowed: allowed ?? { pointsPerGame: 0, reboundsPerGame: 0, assistsPerGame: 0, pointsPercentile: 50 },
    opponentPace: { estimate: opponentProfile?.paceEstimate ?? 0, percentile: opponentProfile?.pacePercentile ?? 50 },
    tierComparison,
    verdict,
  };
}

function clampPercentile(v: number): number {
  return Math.max(0, Math.min(100, v));
}
