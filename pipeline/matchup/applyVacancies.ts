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
import { startingQbOut, teamVacancyBoosts, TeammateLite } from './vacancy';

interface GameLike {
  opponent: string;
  week: number;
  weather: GameWeather | null;
  injuryStatus: InjuryStatus | null;
  recommendation: CompositeResult;
  projections: unknown;
  anytimeTd?: unknown;
  vacancy?: { note: string; carries: number | null; attempts: number | null } | null;
  /** Set on receivers whose starting QB is Out/Doubtful for this game. */
  qbOut?: { note: string; pct: number } | null;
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
  const targetWeek = Math.max(0, ...entries.map((e) => e.upcomingGames[0]?.week ?? 0));
  const boosts = teamVacancyBoosts(lite, targetWeek);
  const qb = startingQbOut(lite, targetWeek);
  const changed: string[] = [];
  for (const e of entries) {
    const game = e.upcomingGames[0];
    if (!game) continue;
    const boost = boosts.get(e.player.gsisId);
    const pos = e.player.position as Pos;
    const qbMult = MODEL.qbOutReceptions[pos];
    const qbOut = qb && qbMult != null ? qb : null;
    if (!boost && !game.vacancy && !qbOut && !game.qbOut) continue;
    const hadBoost = !!game.vacancy;
    const allGames = logs.get(e.player.gsisId)!;
    // A QB who already took over is projected from his games since then only.
    const games = boost?.roleSinceWeek ? allGames.filter((g) => g.week >= boost.roleSinceWeek!) : allGames;
    const opts = { ctx, params: MODEL, opponent: game.opponent, boost, qbOut: qbOut?.weight ?? 0 };
    game.projections = projectRealStats(pos, games, game.recommendation.score, game.weather, opts);
    game.anytimeTd = anytimeTdChance(pos, games, game.recommendation.score, opts);
    game.vacancy = boost ? { note: boost.note, carries: boost.carries ?? null, attempts: boost.attempts ?? null } : null;
    if (qbOut && qbMult != null) {
      const pct = Math.round((1 - qbMult) * qbOut.weight * 100);
      game.qbOut = {
        pct,
        note: `${qbOut.name} (${qbOut.status}) — catches projected ${pct}% lower. In this season's games without their starting QB, WRs caught fewer passes than projected.`,
      };
    } else {
      game.qbOut = null;
    }
    if (boost || hadBoost) changed.push(`${e.player.name}: ${boost ? boost.note : 'teammate back — boost removed'}`);
    if (qbOut) changed.push(`${e.player.name}: starting QB ${qbOut.name} ${qbOut.status} — catches -${game.qbOut!.pct}%`);
  }
  return changed;
}
