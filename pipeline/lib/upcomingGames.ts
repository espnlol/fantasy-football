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

/** A team's remaining regular-season schedule from the current week forward — real games, not the
 * cross-team grid's hypothetical "what if they played every team" view. */
export async function upcomingGamesForTeam(team: string, season: number, maxGames = 4): Promise<UpcomingGame[]> {
  const { rows: games } = await Datasets.games();
  const week = currentWeek(games, season);
  const out: UpcomingGame[] = [];
  for (let w = week; w <= 18 && out.length < maxGames; w++) {
    const info = opponentFor(games, season, w, normalizeTeam(team));
    if (!info) continue;
    out.push({
      season,
      week: w,
      opponent: normalizeTeam(info.opponent),
      homeAway: info.homeAway,
      gameDate: info.game.gameday || null,
      gameTime: info.game.gametime || null,
      roof: info.game.roof || null,
      stadium: info.game.stadium || null,
    });
  }
  return out;
}
