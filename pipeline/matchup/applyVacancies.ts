/**
 * Re-projects a team's next game for the players who pick up work when a teammate is ruled out
 * (see vacancy.ts), and clears a boost that no longer applies. Shared by generate-player-data and
 * the quick injury refresh (update-injuries), so both always agree.
 */
import { GameWeather } from '../lib/weather';
import { InjuryStatus } from './injury';
import { MODEL, Pos } from './model';
import { ProjectionContext } from './projectionContext';
import { seasonGameLog, projectRealStats, anytimeTdChance } from './realStats';
import { CompositeResult } from './util';
import { teamVacancyBoosts, TeammateLite } from './vacancy';

interface GameLike {
  opponent: string;
  weather: GameWeather | null;
  injuryStatus: InjuryStatus | null;
  recommendation: CompositeResult;
  projections: unknown;
  anytimeTd?: unknown;
  vacancy?: { note: string; carries: number | null; attempts: number | null } | null;
}
interface EntryLike {
  player: { gsisId: string; name: string; position: string };
  depthChart?: { rank: number } | null;
  upcomingGames: GameLike[];
}

export async function applyTeamVacancies(entries: EntryLike[], season: number, ctx: ProjectionContext): Promise<string[]> {
  const logs = new Map<string, Awaited<ReturnType<typeof seasonGameLog>>>();
  const lite: TeammateLite[] = [];
  for (const e of entries) {
    const games = await seasonGameLog(e.player.gsisId, season);
    logs.set(e.player.gsisId, games);
    lite.push({
      gsisId: e.player.gsisId,
      name: e.player.name,
      position: e.player.position,
      depthRank: e.depthChart?.rank ?? null,
      status: e.upcomingGames[0]?.injuryStatus?.status ?? null,
      games,
    });
  }
  const boosts = teamVacancyBoosts(lite);
  const changed: string[] = [];
  for (const e of entries) {
    const game = e.upcomingGames[0];
    if (!game) continue;
    const boost = boosts.get(e.player.gsisId);
    if (!boost && !game.vacancy) continue;
    const pos = e.player.position as Pos;
    const games = logs.get(e.player.gsisId)!;
    const opts = { ctx, params: MODEL, opponent: game.opponent, boost };
    game.projections = projectRealStats(pos, games, game.recommendation.score, game.weather, opts);
    game.anytimeTd = anytimeTdChance(pos, games, game.recommendation.score, opts);
    game.vacancy = boost ? { note: boost.note, carries: boost.carries ?? null, attempts: boost.attempts ?? null } : null;
    changed.push(`${e.player.name}: ${boost ? boost.note : 'teammate back — boost removed'}`);
  }
  return changed;
}
