import { Datasets } from '../lib/datasets';
import { num } from '../lib/csv';
import { normalizeTeam } from '../lib/teams';
import { divisionRivals } from '../lib/divisions';

export interface GameLine {
  season: number;
  week: number;
  opponent: string;
  team: string;
  statline: {
    targets: number;
    receptions: number;
    recYards: number;
    recTd: number;
    carries: number;
    rushYards: number;
    rushTd: number;
    attempts: number;
    passYards: number;
    passTd: number;
    interceptions: number;
  };
  pprPoints: number;
}

export async function playerVsOpponentHistory(gsisId: string, opponent: string): Promise<GameLine[]> {
  const { rows } = await Datasets.playerStats();
  const opp = normalizeTeam(opponent);
  const games: GameLine[] = [];
  for (const row of rows) {
    if (row.player_id !== gsisId) continue;
    if (row.season_type !== 'REG') continue;
    if (normalizeTeam(row.opponent_team) !== opp) continue;
    games.push({
      season: Number(row.season),
      week: Number(row.week),
      opponent: opp,
      team: normalizeTeam(row.recent_team),
      statline: {
        targets: num(row, 'targets') ?? 0,
        receptions: num(row, 'receptions') ?? 0,
        recYards: num(row, 'receiving_yards') ?? 0,
        recTd: num(row, 'receiving_tds') ?? 0,
        carries: num(row, 'carries') ?? 0,
        rushYards: num(row, 'rushing_yards') ?? 0,
        rushTd: num(row, 'rushing_tds') ?? 0,
        attempts: num(row, 'attempts') ?? 0,
        passYards: num(row, 'passing_yards') ?? 0,
        passTd: num(row, 'passing_tds') ?? 0,
        interceptions: num(row, 'interceptions') ?? 0,
      },
      pprPoints: num(row, 'fantasy_points_ppr') ?? 0,
    });
  }
  games.sort((a, b) => b.season - a.season || b.week - a.week);
  return games;
}

/**
 * A player's games against ALL of their team's current division rivals (not just the one they're
 * about to play) — division games are a real, well-known NFL effect (familiarity with the scheme,
 * closer margins) but any single rival is only played twice a season, too thin a sample on its
 * own; pooling all 3 rivals gives a real sample without waiting years for it.
 */
export async function divisionGameHistory(gsisId: string, team: string): Promise<GameLine[]> {
  const rivals = new Set(divisionRivals(team));
  if (rivals.size === 0) return [];
  const { rows } = await Datasets.playerStats();
  const games: GameLine[] = [];
  for (const row of rows) {
    if (row.player_id !== gsisId) continue;
    if (row.season_type !== 'REG') continue;
    if (!rivals.has(normalizeTeam(row.opponent_team))) continue;
    games.push({
      season: Number(row.season),
      week: Number(row.week),
      opponent: normalizeTeam(row.opponent_team),
      team: normalizeTeam(row.recent_team),
      statline: {
        targets: num(row, 'targets') ?? 0,
        receptions: num(row, 'receptions') ?? 0,
        recYards: num(row, 'receiving_yards') ?? 0,
        recTd: num(row, 'receiving_tds') ?? 0,
        carries: num(row, 'carries') ?? 0,
        rushYards: num(row, 'rushing_yards') ?? 0,
        rushTd: num(row, 'rushing_tds') ?? 0,
        attempts: num(row, 'attempts') ?? 0,
        passYards: num(row, 'passing_yards') ?? 0,
        passTd: num(row, 'passing_tds') ?? 0,
        interceptions: num(row, 'interceptions') ?? 0,
      },
      pprPoints: num(row, 'fantasy_points_ppr') ?? 0,
    });
  }
  games.sort((a, b) => b.season - a.season || b.week - a.week);
  return games;
}

export interface HistorySummary {
  games: number;
  avgPpr: number;
  totalTd: number;
}

export function summarizeHistory(games: GameLine[]): HistorySummary {
  if (games.length === 0) return { games: 0, avgPpr: 0, totalTd: 0 };
  const totalPpr = games.reduce((s, g) => s + g.pprPoints, 0);
  const totalTd = games.reduce((s, g) => s + g.statline.recTd + g.statline.rushTd + g.statline.passTd, 0);
  return { games: games.length, avgPpr: Math.round((totalPpr / games.length) * 10) / 10, totalTd };
}
