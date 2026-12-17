import { Datasets } from './datasets';
import { isRealTeam } from './teams';

export type PositionGroup = 'G' | 'F' | 'C';

export interface PlayerCandidate {
  athleteId: number;
  name: string;
  team: string;
  position: string;
  positionGroup: PositionGroup;
}

function positionGroupFor(code: string | null): PositionGroup | null {
  if (code === 'G' || code === 'PG' || code === 'SG') return 'G';
  if (code === 'F' || code === 'SF' || code === 'PF') return 'F';
  if (code === 'C') return 'C';
  return null;
}

/** player_box is a per-game log, not a roster snapshot — "current roster" is derived by taking
 * each athlete's most recent game row this season (same fix the NHL project needed for its
 * rolling rosters release, just applied to a box score instead). Filters out DNPs (no
 * meaningful stat line) and the All-Star Game's exhibition "teams." Requires at least
 * MIN_GAMES games played this season so a cross-team grid cell isn't built on 1-2 noisy games. */
export async function listCurrentRoster(season: number, minGames = 3): Promise<PlayerCandidate[]> {
  const rows = await Datasets.playerBox(season);
  const latestByPlayer = new Map<number, Record<string, unknown>>();
  const gamesPlayed = new Map<number, number>();

  for (const row of rows) {
    if (row.season_type !== 2) continue;
    if (row.did_not_play) continue;
    const team = row.team_abbreviation == null ? null : String(row.team_abbreviation);
    if (!isRealTeam(team)) continue;
    const athleteId = Number(row.athlete_id);
    gamesPlayed.set(athleteId, (gamesPlayed.get(athleteId) ?? 0) + 1);
    const existing = latestByPlayer.get(athleteId);
    if (!existing || String(row.game_date) > String(existing.game_date)) {
      latestByPlayer.set(athleteId, row);
    }
  }

  const out: PlayerCandidate[] = [];
  for (const [athleteId, row] of latestByPlayer) {
    if ((gamesPlayed.get(athleteId) ?? 0) < minGames) continue;
    const positionGroup = positionGroupFor(row.athlete_position_abbreviation == null ? null : String(row.athlete_position_abbreviation));
    if (!positionGroup) continue;
    out.push({
      athleteId,
      name: String(row.athlete_display_name),
      team: String(row.team_abbreviation),
      position: String(row.athlete_position_abbreviation),
      positionGroup,
    });
  }
  return out;
}
