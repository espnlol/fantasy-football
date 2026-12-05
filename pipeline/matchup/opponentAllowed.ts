import { Datasets } from '../lib/datasets';
import { num } from '../lib/csv';
import { normalizeTeam } from '../lib/teams';
import { percentileRank, tierFromPercentile, Tier, allowedTierMatchupPhrase } from './util';

export type TrackedPosition = 'WR' | 'RB' | 'QB' | 'TE';

export interface AllowedSplit {
  team: string;
  season: number;
  games: number;
  perGame: {
    receptions: number;
    targets: number;
    recYards: number;
    recTd: number;
    carries: number;
    rushYards: number;
    rushTd: number;
    completions: number;
    passAttempts: number;
    passYards: number;
    passTd: number;
    interceptions: number;
    pprPoints: number;
  };
  /** Higher = this defense allows MORE fantasy production to the position (a more favorable matchup). */
  percentileAgainstPosition: number;
  tier: Tier;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

let allowedCache = new Map<string, Map<string, AllowedSplit>>();

export async function allowedSplitsForSeason(season: number, position: TrackedPosition): Promise<Map<string, AllowedSplit>> {
  const cacheKey = `${season}|${position}`;
  const cached = allowedCache.get(cacheKey);
  if (cached) return cached;

  const { rows } = await Datasets.playerStats();
  const byTeam = new Map<string, { games: Set<string>; totals: Record<string, number> }>();
  for (const row of rows) {
    if (Number(row.season) !== season || row.season_type !== 'REG') continue;
    if (row.position !== position) continue;
    const opp = normalizeTeam(row.opponent_team);
    const entry = byTeam.get(opp) ?? {
      games: new Set<string>(),
      totals: {
        receptions: 0,
        targets: 0,
        recYards: 0,
        recTd: 0,
        carries: 0,
        rushYards: 0,
        rushTd: 0,
        completions: 0,
        passAttempts: 0,
        passYards: 0,
        passTd: 0,
        interceptions: 0,
        pprPoints: 0,
      },
    };
    entry.games.add(`${row.season}-${row.week}`);
    entry.totals.receptions += num(row, 'receptions') ?? 0;
    entry.totals.targets += num(row, 'targets') ?? 0;
    entry.totals.recYards += num(row, 'receiving_yards') ?? 0;
    entry.totals.recTd += num(row, 'receiving_tds') ?? 0;
    entry.totals.carries += num(row, 'carries') ?? 0;
    entry.totals.rushYards += num(row, 'rushing_yards') ?? 0;
    entry.totals.rushTd += num(row, 'rushing_tds') ?? 0;
    entry.totals.completions += num(row, 'completions') ?? 0;
    entry.totals.passAttempts += num(row, 'attempts') ?? 0;
    entry.totals.passYards += num(row, 'passing_yards') ?? 0;
    entry.totals.passTd += num(row, 'passing_tds') ?? 0;
    entry.totals.interceptions += num(row, 'interceptions') ?? 0;
    entry.totals.pprPoints += num(row, 'fantasy_points_ppr') ?? 0;
    byTeam.set(opp, entry);
  }

  const ppgByTeam = new Map<string, number>();
  for (const [team, v] of byTeam) {
    const g = v.games.size || 1;
    ppgByTeam.set(team, v.totals.pprPoints / g);
  }
  const rawValues = [...ppgByTeam.values()];
  const leagueMeanPpg = rawValues.length > 0 ? rawValues.reduce((s, v) => s + v, 0) / rawValues.length : 0;

  // Shrink each team's ppg toward the league mean as if PRIOR_GAMES more average games had also
  // been observed — a team that's faced few games (or a short/unlucky slate) at this position
  // shouldn't look like a real outlier matchup off noise alone. Only the PERCENTILE/tier is based
  // on the shrunk value; perGame.pprPoints below stays the true observed average.
  const PRIOR_GAMES = 6;
  const shrunkByTeam = new Map<string, number>();
  for (const [team, ppg] of ppgByTeam) {
    const g = byTeam.get(team)!.games.size || 1;
    shrunkByTeam.set(team, (ppg * g + leagueMeanPpg * PRIOR_GAMES) / (g + PRIOR_GAMES));
  }
  const shrunkValues = [...shrunkByTeam.values()];

  const result = new Map<string, AllowedSplit>();
  for (const [team, v] of byTeam) {
    const g = v.games.size || 1;
    const ppg = v.totals.pprPoints / g;
    const pct = percentileRank(shrunkValues, shrunkByTeam.get(team)!, true);
    result.set(team, {
      team,
      season,
      games: g,
      perGame: {
        receptions: round1(v.totals.receptions / g),
        targets: round1(v.totals.targets / g),
        recYards: round1(v.totals.recYards / g),
        recTd: round1(v.totals.recTd / g),
        carries: round1(v.totals.carries / g),
        rushYards: round1(v.totals.rushYards / g),
        rushTd: round1(v.totals.rushTd / g),
        completions: round1(v.totals.completions / g),
        passAttempts: round1(v.totals.passAttempts / g),
        passYards: round1(v.totals.passYards / g),
        passTd: round1(v.totals.passTd / g),
        interceptions: round1(v.totals.interceptions / g),
        pprPoints: round1(ppg),
      },
      percentileAgainstPosition: Math.round(pct * 10) / 10,
      tier: tierFromPercentile(pct),
    });
  }
  allowedCache.set(cacheKey, result);
  return result;
}

export async function allowedSplitForTeam(team: string, season: number, position: TrackedPosition): Promise<AllowedSplit | null> {
  const map = await allowedSplitsForSeason(season, position);
  return map.get(normalizeTeam(team)) ?? null;
}

let recentAllowedCache = new Map<string, { games: number; pprPointsPerGame: number } | null>();

export async function recentAllowed(
  team: string,
  season: number,
  position: TrackedPosition,
  lastN = 4,
): Promise<{ games: number; pprPointsPerGame: number } | null> {
  const cacheKey = `${normalizeTeam(team)}|${season}|${position}|${lastN}`;
  if (recentAllowedCache.has(cacheKey)) return recentAllowedCache.get(cacheKey)!;

  const { rows } = await Datasets.playerStats();
  const opp = normalizeTeam(team);
  const byWeek = new Map<number, number>();
  for (const row of rows) {
    if (Number(row.season) !== season || row.season_type !== 'REG') continue;
    if (row.position !== position) continue;
    if (normalizeTeam(row.opponent_team) !== opp) continue;
    const wk = Number(row.week);
    byWeek.set(wk, (byWeek.get(wk) ?? 0) + (num(row, 'fantasy_points_ppr') ?? 0));
  }
  const weeks = [...byWeek.keys()].sort((a, b) => b - a).slice(0, lastN);
  if (weeks.length === 0) {
    recentAllowedCache.set(cacheKey, null);
    return null;
  }
  const total = weeks.reduce((s, w) => s + (byWeek.get(w) ?? 0), 0);
  const result = { games: weeks.length, pprPointsPerGame: round1(total / weeks.length) };
  recentAllowedCache.set(cacheKey, result);
  return result;
}

export function clearAllowedCache(): void {
  allowedCache = new Map();
  recentAllowedCache = new Map();
}

/** The component detail line for an "allowed to position" split — real per-game stats first (what
 * the projections are in), fantasy points only as a parenthetical, since this view never projects
 * fantasy points. These totals are everything the defense gave up to the position per game, all
 * players at it combined. */
export function allowedDetail(split: AllowedSplit, position: TrackedPosition, when: 'this season' | 'last season'): string {
  const g = split.perGame;
  const lead =
    position === 'QB'
      ? `${g.passYards} pass yd/gm and ${g.passTd} pass TD/gm`
      : position === 'RB'
        ? `${g.rushYards} rush yd/gm, ${g.recYards} rec yd/gm and ${round1(g.rushTd + g.recTd)} TD/gm`
        : `${g.receptions} rec/gm, ${g.recYards} rec yd/gm and ${g.recTd} rec TD/gm`;
  const sample = when === 'this season' ? `over ${split.games} game(s)` : 'full season';
  return `${lead} allowed to ${position}s ${when} — ${allowedTierMatchupPhrase(split.tier)} (${g.pprPoints} fantasy pts/gm, ${sample})`;
}
