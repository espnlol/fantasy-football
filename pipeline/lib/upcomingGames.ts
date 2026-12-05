import { Datasets, opponentFor, currentWeek } from './datasets';
import { normalizeTeam } from './teams';

export interface UpcomingGame {
  season: number;
  week: number;
  opponent: string;
  homeAway: 'home' | 'away';
  gameDate: string | null;
  gameTime: string | null;
  /** 'outdoors' | 'dome' | 'closed' | 'open' (retractable roof, open) — straight from nflverse's own
   * schedule data, known in advance regardless of whether the game's been played. This is the one
   * honest weather-adjacent signal available here: see getWeatherContext for why a live forecast isn't. */
  roof: string | null;
  stadium: string | null;
}

/** nflverse leaves `roof` blank for some future games at retractable-roof stadiums (the open/closed
 * call is made on game day). Known retractable hosts get 'retractable' instead of "unknown". */
const RETRACTABLE_ROOF_HOSTS: Record<string, string> = {
  ATL: 'retractable',
  ARI: 'retractable',
  DAL: 'retractable',
  HOU: 'retractable',
  IND: 'retractable',
};

/** A team's remaining regular-season schedule from the current week forward — real games, not the
 * cross-team grid's hypothetical "what if they played every team" view. */
export async function upcomingGamesForTeam(team: string, season: number, maxGames = 4): Promise<UpcomingGame[]> {
  const { rows: games } = await Datasets.games();
  const week = currentWeek(games, season);
  const out: UpcomingGame[] = [];
  for (let w = week; w <= 18 && out.length < maxGames; w++) {
    const info = opponentFor(games, season, w, normalizeTeam(team));
    if (!info) continue;
    // The league's "current week" is the earliest week with ANY unplayed game, so a team that
    // already played Thursday night is still in it — skip a game that's already been scored,
    // or its "next game" would be the one it just played.
    if (info.game.home_score || info.game.away_score) continue;
    out.push({
      season,
      week: w,
      opponent: normalizeTeam(info.opponent),
      homeAway: info.homeAway,
      gameDate: info.game.gameday || null,
      gameTime: info.game.gametime || null,
      roof: info.game.roof || RETRACTABLE_ROOF_HOSTS[normalizeTeam(info.game.home_team)] || null,
      stadium: info.game.stadium || null,
    });
  }
  return out;
}
