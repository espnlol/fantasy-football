import { Datasets } from '../lib/datasets';
import { isRealTeam } from '../lib/teams';
import { average, round2 } from '../lib/stats';
import { PositionGroup } from '../lib/players';

export interface TierComparison {
  tier: string;
  minGamesForTier: number;
  playersInTier: number;
  gamesVsOpponentSample: number;
  pointsPerGameVsOpponent: number | null;
  leagueWidePointsPerGame: number;
}

/** Tiered by points+rebounds+assists per game (a simple, transparent "overall production" proxy
 * — not a position-specific stat mix like true usage rate or PER, which this dataset can't
 * derive cleanly) within each position group, same spirit as the NHL build's points-per-game
 * forward/defense tiers. */
const TIERS = [
  { tier: 'Star (25+ PRA/gm)', min: 25, max: Infinity },
  { tier: 'Starter (15-25 PRA/gm)', min: 15, max: 25 },
  { tier: 'Rotation (<15 PRA/gm)', min: -Infinity, max: 15 },
];

function posGroupFor(code: string | null): PositionGroup | null {
  if (code === 'G' || code === 'PG' || code === 'SG') return 'G';
  if (code === 'F' || code === 'SF' || code === 'PF') return 'F';
  if (code === 'C') return 'C';
  return null;
}

interface TierTable {
  playerTier: Map<number, number>;
  tierPlayerCount: number[];
  leagueWidePointsPerGame: number[];
  vsOpponent: Map<string, { points: number; games: number }>;
}

const tierTableCache = new Map<string, Promise<TierTable>>();

function buildTierTable(season: number, positionGroup: PositionGroup, minGamesForTier: number): Promise<TierTable> {
  const key = `${season}:${positionGroup}:${minGamesForTier}`;
  let cached = tierTableCache.get(key);
  if (!cached) {
    cached = (async () => {
      const rows = await Datasets.playerBox(season);

      const byPlayer = new Map<number, { pra: number; points: number; games: number }>();
      for (const row of rows) {
        if (row.season_type !== 2 || row.did_not_play) continue;
        if (!isRealTeam(row.team_abbreviation == null ? null : String(row.team_abbreviation))) continue;
        const grp = posGroupFor(row.athlete_position_abbreviation == null ? null : String(row.athlete_position_abbreviation));
        if (grp !== positionGroup) continue;
        const id = Number(row.athlete_id);
        const existing = byPlayer.get(id) ?? { pra: 0, points: 0, games: 0 };
        existing.pra += (Number(row.points) || 0) + (Number(row.rebounds) || 0) + (Number(row.assists) || 0);
        existing.points += Number(row.points) || 0;
        existing.games += 1;
        byPlayer.set(id, existing);
      }

      const leagueRatesByTier: number[][] = TIERS.map(() => []);
      const playerTier = new Map<number, number>();
      for (const [id, agg] of byPlayer) {
        if (agg.games < minGamesForTier) continue;
        const praRate = agg.pra / agg.games;
        const tierIndex = TIERS.findIndex((t) => praRate >= t.min && praRate < t.max);
        const idx = tierIndex === -1 ? TIERS.length - 1 : tierIndex;
        playerTier.set(id, idx);
        leagueRatesByTier[idx].push(agg.points / agg.games);
      }

      const vsOpponent = new Map<string, { points: number; games: number }>();
      for (const row of rows) {
        if (row.season_type !== 2 || row.did_not_play) continue;
        const opp = row.opponent_team_abbreviation == null ? null : String(row.opponent_team_abbreviation);
        if (!isRealTeam(opp)) continue;
        const id = Number(row.athlete_id);
        const tierIndex = playerTier.get(id);
        if (tierIndex == null) continue;
        const key2 = `${tierIndex}:${opp}`;
        const existing = vsOpponent.get(key2) ?? { points: 0, games: 0 };
        existing.points += Number(row.points) || 0;
        existing.games += 1;
        vsOpponent.set(key2, existing);
      }

      const tierPlayerCount = TIERS.map((_, i) => [...playerTier.values()].filter((t) => t === i).length);

      return {
        playerTier,
        tierPlayerCount,
        leagueWidePointsPerGame: leagueRatesByTier.map((rates) => average(rates)),
        vsOpponent,
      };
    })();
    tierTableCache.set(key, cached);
  }
  return cached;
}

export async function tierVsOpponent(
  athleteId: number,
  positionGroup: PositionGroup,
  opponent: string,
  season: number,
  minGamesForTier = 8,
): Promise<TierComparison | null> {
  const table = await buildTierTable(season, positionGroup, minGamesForTier);
  const tierIndex = table.playerTier.get(athleteId);
  if (tierIndex == null) return null;

  const agg = table.vsOpponent.get(`${tierIndex}:${opponent}`);
  return {
    tier: TIERS[tierIndex].tier,
    minGamesForTier,
    playersInTier: table.tierPlayerCount[tierIndex],
    gamesVsOpponentSample: agg?.games ?? 0,
    pointsPerGameVsOpponent: agg && agg.games > 0 ? round2(agg.points / agg.games) : null,
    leagueWidePointsPerGame: round2(table.leagueWidePointsPerGame[tierIndex]),
  };
}
