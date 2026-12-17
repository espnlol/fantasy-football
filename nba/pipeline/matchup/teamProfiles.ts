import { Datasets } from '../lib/datasets';
import { isRealTeam } from '../lib/teams';
import { average, round2 } from '../lib/stats';
import { percentileRank } from './util';
import { PositionGroup } from '../lib/players';

export interface AllowedByPosition {
  pointsPerGame: number;
  reboundsPerGame: number;
  assistsPerGame: number;
  pointsPercentile: number; // vs league, higher = more points allowed = easier matchup for the scorer
}

export interface TeamProfile {
  team: string;
  season: number;
  gamesPlayed: number;
  allowedToGuards: AllowedByPosition;
  allowedToForwards: AllowedByPosition;
  allowedToCenters: AllowedByPosition;
  paceEstimate: number; // estimated possessions/game, this team's games
  pacePercentile: number; // higher = faster pace = more scoring opportunities league-wide
}

/** Computed once per season and shared across every player's analysis — recomputing a
 * league-wide aggregation per player would mean redoing the same work hundreds of times over
 * one generate-grid-data run (once per player x every other team). */
const profileCache = new Map<number, Promise<Map<string, TeamProfile>>>();

export function teamProfilesForSeason(season: number): Promise<Map<string, TeamProfile>> {
  let cached = profileCache.get(season);
  if (!cached) {
    cached = buildTeamProfiles(season);
    profileCache.set(season, cached);
  }
  return cached;
}

function allowedBucket() {
  return { games: new Set<string>(), points: 0, rebounds: 0, assists: 0 };
}

async function buildTeamProfiles(season: number): Promise<Map<string, TeamProfile>> {
  const [playerRows, teamRows] = await Promise.all([Datasets.playerBox(season), Datasets.teamBox(season)]);

  const teams = new Set<string>();
  const allowed = new Map<string, { G: ReturnType<typeof allowedBucket>; F: ReturnType<typeof allowedBucket>; C: ReturnType<typeof allowedBucket> }>();
  const gamesPlayed = new Map<string, Set<string>>();

  function posGroupFor(code: string | null): PositionGroup | null {
    if (code === 'G' || code === 'PG' || code === 'SG') return 'G';
    if (code === 'F' || code === 'SF' || code === 'PF') return 'F';
    if (code === 'C') return 'C';
    return null;
  }

  for (const row of playerRows) {
    if (row.season_type !== 2) continue;
    if (row.did_not_play) continue;
    const opp = row.opponent_team_abbreviation == null ? null : String(row.opponent_team_abbreviation);
    const own = row.team_abbreviation == null ? null : String(row.team_abbreviation);
    if (!isRealTeam(opp) || !isRealTeam(own)) continue;
    teams.add(own as string);
    teams.add(opp as string);

    const grp = posGroupFor(row.athlete_position_abbreviation == null ? null : String(row.athlete_position_abbreviation));
    if (!grp) continue;

    // This player's stats this game count as "allowed" by their opponent (the defending team).
    const bucketSet = allowed.get(opp as string) ?? { G: allowedBucket(), F: allowedBucket(), C: allowedBucket() };
    const bucket = bucketSet[grp];
    bucket.games.add(String(row.game_id));
    bucket.points += Number(row.points) || 0;
    bucket.rebounds += Number(row.rebounds) || 0;
    bucket.assists += Number(row.assists) || 0;
    allowed.set(opp as string, bucketSet);

    const gs = gamesPlayed.get(own as string) ?? new Set<string>();
    gs.add(String(row.game_id));
    gamesPlayed.set(own as string, gs);
  }

  // Pace: estimated possessions/game, from team_box (own box only — a team's pace is symmetric
  // across both sides of a game, so there's no "allowed" version of this, just one number).
  const paceByTeam = new Map<string, number[]>();
  for (const row of teamRows) {
    if (row.season_type !== 2) continue;
    const team = row.team_abbreviation == null ? null : String(row.team_abbreviation);
    if (!isRealTeam(team)) continue;
    const fga = Number(row.field_goals_attempted) || 0;
    const oreb = Number(row.offensive_rebounds) || 0;
    const tov = Number(row.total_turnovers ?? row.turnovers) || 0;
    const fta = Number(row.free_throws_attempted) || 0;
    const poss = fga - oreb + tov + 0.44 * fta;
    if (poss <= 0) continue;
    const arr = paceByTeam.get(team as string) ?? [];
    arr.push(poss);
    paceByTeam.set(team as string, arr);
  }

  const leaguePace = [...paceByTeam.values()].map((arr) => average(arr));
  const leaguePointsG = [...allowed.values()].map((b) => (b.G.games.size ? b.G.points / b.G.games.size : 0));
  const leaguePointsF = [...allowed.values()].map((b) => (b.F.games.size ? b.F.points / b.F.games.size : 0));
  const leaguePointsC = [...allowed.values()].map((b) => (b.C.games.size ? b.C.points / b.C.games.size : 0));

  function toAllowed(bucket: ReturnType<typeof allowedBucket>, leaguePoints: number[]): AllowedByPosition {
    const g = bucket.games.size || 1;
    const ppg = bucket.points / g;
    return {
      pointsPerGame: round2(ppg),
      reboundsPerGame: round2(bucket.rebounds / g),
      assistsPerGame: round2(bucket.assists / g),
      pointsPercentile: round2(percentileRank(ppg, leaguePoints, true)),
    };
  }

  const profiles = new Map<string, TeamProfile>();
  for (const team of teams) {
    const bucketSet = allowed.get(team) ?? { G: allowedBucket(), F: allowedBucket(), C: allowedBucket() };
    const pace = average(paceByTeam.get(team) ?? []);
    profiles.set(team, {
      team,
      season,
      gamesPlayed: gamesPlayed.get(team)?.size ?? 0,
      allowedToGuards: toAllowed(bucketSet.G, leaguePointsG),
      allowedToForwards: toAllowed(bucketSet.F, leaguePointsF),
      allowedToCenters: toAllowed(bucketSet.C, leaguePointsC),
      paceEstimate: round2(pace),
      pacePercentile: round2(percentileRank(pace, leaguePace, true)),
    });
  }
  return profiles;
}
