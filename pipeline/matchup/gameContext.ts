/**
 * Team-level context for one upcoming game, all from this season's own results (no sportsbook
 * lines): how many offensive plays each team runs and faces (pace), each team's average scoring
 * margin (a strength rating for game script), and whether key players are out — the team's own
 * starting QB, and the opponent's top cornerback.
 */
import { Datasets } from '../lib/datasets';
import { num } from '../lib/csv';
import { normalizeTeam } from '../lib/teams';

export interface TeamRates {
  games: number;
  /** Offensive plays per game (pass attempts + sacks + carries). */
  plays: number;
  /** Offensive plays opponents ran against this defense, per game. */
  playsFaced: number;
  /** Average points scored minus allowed per game. */
  margin: number;
}

export interface LeagueContext {
  teams: Map<string, TeamRates>;
  leaguePlays: number;
}

/** `beforeWeek` limits results to earlier weeks (the backtest's point-in-time view). */
export async function buildLeagueContext(season: number, beforeWeek = 99): Promise<LeagueContext> {
  const { rows } = await Datasets.playerStats();
  const playsByTeamWeek = new Map<string, { team: string; opp: string; plays: number }>();
  for (const r of rows) {
    if (Number(r.season) !== season || r.season_type !== 'REG' || Number(r.week) >= beforeWeek) continue;
    const team = normalizeTeam(r.recent_team);
    const key = `${team}|${r.week}`;
    const e = playsByTeamWeek.get(key) ?? { team, opp: normalizeTeam(r.opponent_team), plays: 0 };
    e.plays += (num(r, 'attempts') ?? 0) + (num(r, 'sacks') ?? 0) + (num(r, 'carries') ?? 0);
    playsByTeamWeek.set(key, e);
  }
  const acc = new Map<string, { games: number; plays: number; faced: number; facedGames: number; margin: number; marginGames: number }>();
  const get = (t: string) => {
    let e = acc.get(t);
    if (!e) acc.set(t, (e = { games: 0, plays: 0, faced: 0, facedGames: 0, margin: 0, marginGames: 0 }));
    return e;
  };
  for (const { team, opp, plays } of playsByTeamWeek.values()) {
    const a = get(team);
    a.games++;
    a.plays += plays;
    const d = get(opp);
    d.faced += plays;
    d.facedGames++;
  }
  const { rows: games } = await Datasets.games();
  for (const g of games) {
    if (Number(g.season) !== season || g.game_type !== 'REG' || Number(g.week) >= beforeWeek) continue;
    if (!g.home_score && !g.away_score) continue;
    const hs = Number(g.home_score);
    const as = Number(g.away_score);
    const h = get(normalizeTeam(g.home_team));
    const a = get(normalizeTeam(g.away_team));
    h.margin += hs - as;
    h.marginGames++;
    a.margin += as - hs;
    a.marginGames++;
  }
  const teams = new Map<string, TeamRates>();
  let total = 0;
  let n = 0;
  for (const [t, a] of acc) {
    if (!a.games) continue;
    const rates = {
      games: a.games,
      plays: a.plays / a.games,
      playsFaced: a.facedGames ? a.faced / a.facedGames : a.plays / a.games,
      margin: a.marginGames ? a.margin / a.marginGames : 0,
    };
    teams.set(t, rates);
    total += rates.plays;
    n++;
  }
  return { teams, leaguePlays: n ? total / n : 60 };
}

export interface GameContext {
  /** Expected plays in this game for the team vs a league-average matchup (1.0 = average). */
  paceRatio: number;
  /** Team's margin rating minus the opponent's (points/game): positive = the stronger team. */
  marginDiff: number;
  /** The team's starting QB is out (or doubtful). */
  qbOut: boolean;
  /** The opponent's top cornerback is out (or doubtful). */
  oppTopCbOut: boolean;
}

export function gameContextFor(league: LeagueContext, team: string, opponent: string, qbOut: boolean, oppTopCbOut: boolean): GameContext {
  const t = league.teams.get(normalizeTeam(team));
  const o = league.teams.get(normalizeTeam(opponent));
  const lp = league.leaguePlays || 60;
  const paceRatio = t && o ? (t.plays / lp + o.playsFaced / lp) / 2 : 1;
  const marginDiff = t && o ? t.margin - o.margin : 0;
  return { paceRatio, marginDiff, qbOut, oppTopCbOut };
}
