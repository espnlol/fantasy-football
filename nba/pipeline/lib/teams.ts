/** ESPN's player-box release tags the All-Star Game's three exhibition "teams" with the same
 * season_type (2 = regular season) as real games — these are the only reliable way to exclude
 * them, since there's no separate flag for "this isn't a real team." */
export const NON_FRANCHISE_TEAMS = new Set(['STARS', 'STRIPES', 'WORLD']);

export function isRealTeam(abbr: string | null | undefined): boolean {
  return !!abbr && !NON_FRANCHISE_TEAMS.has(abbr);
}
