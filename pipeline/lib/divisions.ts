import { normalizeTeam } from './teams';

/** Current NFL division alignment — realignment is rare enough that this is safe to hardcode
 * rather than derive from a dataset. */
export const DIVISIONS: Record<string, string[]> = {
  'AFC East': ['BUF', 'MIA', 'NE', 'NYJ'],
  'AFC North': ['BAL', 'CIN', 'CLE', 'PIT'],
  'AFC South': ['HOU', 'IND', 'JAX', 'TEN'],
  'AFC West': ['DEN', 'KC', 'LAC', 'LV'],
  'NFC East': ['DAL', 'NYG', 'PHI', 'WAS'],
  'NFC North': ['CHI', 'DET', 'GB', 'MIN'],
  'NFC South': ['ATL', 'CAR', 'NO', 'TB'],
  'NFC West': ['ARI', 'LA', 'SEA', 'SF'],
};

const teamToDivision = new Map<string, string>();
for (const [division, teams] of Object.entries(DIVISIONS)) {
  for (const team of teams) teamToDivision.set(team, division);
}

export function isDivisionGame(teamA: string, teamB: string): boolean {
  const a = teamToDivision.get(normalizeTeam(teamA));
  const b = teamToDivision.get(normalizeTeam(teamB));
  return a != null && a === b;
}
