import { Datasets } from '../lib/datasets';
import { isRealTeam } from '../lib/teams';
import { average, round2 } from '../lib/stats';

export interface GameLine {
  season: number;
  gameDate: string;
  opponent: string;
  minutes: number;
  points: number;
  rebounds: number;
  assists: number;
  steals: number;
  blocks: number;
  turnovers: number;
}

export interface HistorySummary {
  games: number;
  pointsPerGame: number;
  reboundsPerGame: number;
  assistsPerGame: number;
  minutesPerGame: number;
}

function toLine(row: Record<string, unknown>): GameLine {
  return {
    season: Number(row.season),
    gameDate: String(row.game_date),
    opponent: String(row.opponent_team_abbreviation),
    minutes: Number(row.minutes) || 0,
    points: Number(row.points) || 0,
    rebounds: Number(row.rebounds) || 0,
    assists: Number(row.assists) || 0,
    steals: Number(row.steals) || 0,
    blocks: Number(row.blocks) || 0,
    turnovers: Number(row.turnovers) || 0,
  };
}

/** Every regular-season game for one player across the given seasons, directly from player_box
 * — no schedule join needed since opponent is already denormalized into each row (unlike the
 * NHL build). `seasons` lets a caller include prior seasons for a "career vs this opponent" look
 * without re-reading the whole dataset per call (each season is independently cached). */
export async function playerGameLog(athleteId: number, seasons: number[]): Promise<GameLine[]> {
  const lines: GameLine[] = [];
  for (const season of seasons) {
    const rows = await Datasets.playerBox(season);
    for (const row of rows) {
      if (row.season_type !== 2) continue;
      if (row.did_not_play) continue;
      if (Number(row.athlete_id) !== athleteId) continue;
      if (!isRealTeam(row.team_abbreviation == null ? null : String(row.team_abbreviation))) continue;
      if (!isRealTeam(row.opponent_team_abbreviation == null ? null : String(row.opponent_team_abbreviation))) continue;
      lines.push(toLine(row));
    }
  }
  return lines.sort((a, b) => a.gameDate.localeCompare(b.gameDate));
}

export function summarizeGames(games: GameLine[]): HistorySummary {
  return {
    games: games.length,
    pointsPerGame: round2(average(games.map((g) => g.points))),
    reboundsPerGame: round2(average(games.map((g) => g.rebounds))),
    assistsPerGame: round2(average(games.map((g) => g.assists))),
    minutesPerGame: round2(average(games.map((g) => g.minutes))),
  };
}
