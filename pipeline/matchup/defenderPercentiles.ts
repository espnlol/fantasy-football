import { normalizeTeam } from '../lib/teams';
import { allCornerbacksForTeam, allLinebackerSafetiesForTeam, CoverageSummary } from './coverage';
import { percentileRank } from './util';

const MIN_TARGETS = 8; // same spirit as the project's other minimum-sample filters — a handful of targets isn't a meaningful coverage rate

/** League-wide passerRatingAllowed for every qualifying cornerback (or LB/S), across all 32
 * teams — built once per (season, pool) and shared by every team's defense-data file, same
 * reuse-across-calls reasoning as allowedSplitsForSeason. Higher passer rating allowed = a
 * weaker defender = a more favorable matchup for the attacking player, so percentileRank is
 * called with higherIsBetter=true, same direction as the team-level "allowed" components. */
const leagueDistCache = new Map<string, Promise<number[]>>();

async function leagueDistribution(season: number, pool: 'CB' | 'LBS', teams: string[]): Promise<number[]> {
  const key = `${season}:${pool}`;
  let cached = leagueDistCache.get(key);
  if (!cached) {
    cached = (async () => {
      const lists = await Promise.all(teams.map((t) => (pool === 'CB' ? allCornerbacksForTeam(t, season) : allLinebackerSafetiesForTeam(t, season))));
      return lists
        .flat()
        .filter((d) => d.targets >= MIN_TARGETS && d.passerRatingAllowed != null)
        .map((d) => d.passerRatingAllowed as number);
    })();
    leagueDistCache.set(key, cached);
  }
  return cached;
}

export interface DefenderOption {
  pfrPlayerId: string;
  name: string;
  games: number;
  targets: number;
  completionPctAllowed: number | null;
  passerRatingAllowed: number | null;
  /** vs the league-wide passerRatingAllowed distribution for this same pool (CB or LB/S) —
   * precomputed so the grid's drill-down can swap defenders without re-deriving it client-side. */
  percentile: number | null;
}

function toOption(d: CoverageSummary, dist: number[]): DefenderOption {
  return {
    pfrPlayerId: d.pfrPlayerId,
    name: d.name,
    games: d.games,
    targets: d.targets,
    completionPctAllowed: d.completionPctAllowed,
    passerRatingAllowed: d.passerRatingAllowed,
    percentile: d.passerRatingAllowed != null && d.targets >= MIN_TARGETS ? Math.round(percentileRank(dist, d.passerRatingAllowed, true) * 10) / 10 : null,
  };
}

export async function cornerbackOptionsForTeam(team: string, season: number, allTeams: string[]): Promise<DefenderOption[]> {
  const [defenders, dist] = await Promise.all([allCornerbacksForTeam(normalizeTeam(team), season), leagueDistribution(season, 'CB', allTeams)]);
  return defenders.map((d) => toOption(d, dist)).sort((a, b) => b.targets - a.targets);
}

export async function linebackerSafetyOptionsForTeam(team: string, season: number, allTeams: string[]): Promise<DefenderOption[]> {
  const [defenders, dist] = await Promise.all([allLinebackerSafetiesForTeam(normalizeTeam(team), season), leagueDistribution(season, 'LBS', allTeams)]);
  return defenders.map((d) => toOption(d, dist)).sort((a, b) => b.targets - a.targets);
}
