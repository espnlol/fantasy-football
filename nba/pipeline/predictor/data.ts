/**
 * Box scores (sportsdataverse hoopR release, built from ESPN) normalized into per-player and
 * per-team game logs for the NBA Player Predictor. Everything the model and the backtest read
 * comes through here, so both see exactly the same numbers.
 */
import { Datasets } from '../lib/datasets';
import { isRealTeam } from '../lib/teams';

export type PosGroup = 'G' | 'F' | 'C';
export const STAT_KEYS = ['min', 'pts', 'reb', 'ast', 'fg3m', 'stl', 'blk', 'tov', 'fga', 'fta', 'oreb'] as const;
export type StatKey = (typeof STAT_KEYS)[number];

export interface PlayerGame {
  gameId: number;
  season: number;
  date: number; // ms, game date (UTC midnight of the US date)
  team: string;
  opp: string;
  home: boolean;
  starter: boolean;
  s: Record<StatKey, number>;
}

export interface PlayerLog {
  id: number;
  name: string;
  pos: PosGroup;
  posRaw: string;
  headshot: string | null;
  games: PlayerGame[]; // played games only (minutes > 0), oldest first
  /** Games his team played where he was listed but didn't play (DNP / inactive), by gameId. */
  missed: Set<number>;
}

export interface TeamGame {
  gameId: number;
  season: number;
  date: number;
  team: string;
  opp: string;
  home: boolean;
  poss: number; // possessions estimate: FGA - OREB + TOV + 0.44 FTA
  pts: number;
  oppPts: number;
}

export function posGroup(abbr: string | null | undefined): PosGroup {
  const a = String(abbr ?? '').toUpperCase();
  if (a === 'C') return 'C';
  if (a === 'PG' || a === 'SG' || a === 'G') return 'G';
  return 'F'; // SF, PF, F, and anything unlabeled
}

const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0);
const dayMs = (v: unknown) => {
  const d = new Date(v as string);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
};

export interface SeasonData {
  players: Map<number, PlayerLog>;
  teamGames: Map<string, TeamGame[]>; // by team, oldest first
}

/** Regular-season games only (season_type 2), real franchises only. */
export async function loadSeasons(seasons: number[], force = false): Promise<SeasonData> {
  const players = new Map<number, PlayerLog>();
  const teamGames = new Map<string, TeamGame[]>();
  for (const season of seasons) {
    const rows = (await Datasets.playerBox(season, force)) as Record<string, unknown>[];
    for (const r of rows) {
      if (Number(r.season_type) !== 2) continue;
      const team = String(r.team_abbreviation ?? '');
      const opp = String(r.opponent_team_abbreviation ?? '');
      if (!isRealTeam(team) || !isRealTeam(opp)) continue;
      const id = n(r.athlete_id);
      let p = players.get(id);
      if (!p) {
        p = { id, name: String(r.athlete_display_name ?? ''), pos: posGroup(r.athlete_position_abbreviation as string), posRaw: String(r.athlete_position_abbreviation ?? ''), headshot: (r.athlete_headshot_href as string) ?? null, games: [], missed: new Set() };
        players.set(id, p);
      }
      // Latest season's listing wins for name/position.
      if (r.athlete_position_abbreviation) {
        p.pos = posGroup(r.athlete_position_abbreviation as string);
        p.posRaw = String(r.athlete_position_abbreviation);
      }
      const min = n(r.minutes);
      if (r.did_not_play || min <= 0) {
        p.missed.add(n(r.game_id));
        continue;
      }
      p.games.push({
        gameId: n(r.game_id),
        season,
        date: dayMs(r.game_date),
        team,
        opp,
        home: r.home_away === 'home',
        starter: !!r.starter,
        s: {
          min,
          pts: n(r.points),
          reb: n(r.rebounds),
          ast: n(r.assists),
          fg3m: n(r.three_point_field_goals_made),
          stl: n(r.steals),
          blk: n(r.blocks),
          tov: n(r.turnovers),
          fga: n(r.field_goals_attempted),
          fta: n(r.free_throws_attempted),
          oreb: n(r.offensive_rebounds),
        },
      });
    }
    const trows = (await Datasets.teamBox(season, force)) as Record<string, unknown>[];
    for (const r of trows) {
      if (Number(r.season_type) !== 2) continue;
      const team = String(r.team_abbreviation ?? '');
      const opp = String(r.opponent_team_abbreviation ?? '');
      if (!isRealTeam(team) || !isRealTeam(opp)) continue;
      const list = teamGames.get(team) ?? [];
      list.push({ gameId: n(r.game_id), season, date: dayMs(r.game_date), team, opp, home: r.team_home_away === 'home', poss: n(r.field_goals_attempted) - n(r.offensive_rebounds) + n(r.total_turnovers ?? r.turnovers) + 0.44 * n(r.free_throws_attempted), pts: n(r.team_score), oppPts: n(r.opponent_team_score) });
      teamGames.set(team, list);
    }
  }
  for (const p of players.values()) p.games.sort((a, b) => a.date - b.date || a.gameId - b.gameId);
  for (const list of teamGames.values()) list.sort((a, b) => a.date - b.date);
  return { players, teamGames };
}
