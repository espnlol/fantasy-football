import { Datasets } from '../lib/datasets';
import { num } from '../lib/csv';
import { normalizeTeam } from '../lib/teams';
import { percentileRank } from './util';
import { TrackedPosition } from './opponentAllowed';

function statFromRow(position: TrackedPosition, row: Record<string, string>): number {
  if (position === 'WR' || position === 'TE') return num(row, 'receiving_yards') ?? 0;
  if (position === 'RB') return (num(row, 'rushing_yards') ?? 0) + (num(row, 'receiving_yards') ?? 0);
  return num(row, 'passing_yards') ?? 0;
}

/** Coefficient of variation (stdev / mean) — a scale-free spread measure, so a QB (passing yards
 * rarely swing below ~150) and a WR (receiving yards can swing from 10 to 150) are comparable.
 * Null below 3 games or a near-zero mean, where "volatile vs steady" isn't a meaningful question. */
export function coefficientOfVariation(values: number[]): number | null {
  if (values.length < 3) return null;
  const mean = values.reduce((s, x) => s + x, 0) / values.length;
  if (mean <= 5) return null;
  const variance = values.reduce((s, x) => s + (x - mean) ** 2, 0) / values.length;
  return Math.sqrt(variance) / mean;
}

const POSITIONS: TrackedPosition[] = ['WR', 'RB', 'QB', 'TE'];

export interface VolatilityContext {
  /** This season's CV of each tracked player's own game-by-game caliber stat — real spread across
   * actual games played, not a trend-vs-season-average comparison. */
  playerCv: Map<string, number>;
  /** League distribution of playerCv, one list per position, for percentile ranking (raw CV isn't
   * comparable across positions — see coefficientOfVariation). */
  playerCvByPosition: Record<TrackedPosition, number[]>;
  /** Each team's own week-to-week inconsistency in what it allows to a position — a defense that
   * shuts a position down most weeks then gets torched once adds boom/bust risk independent of
   * the player's own tendencies. */
  teamAllowedCv: Record<TrackedPosition, Map<string, number>>;
  teamAllowedCvByPosition: Record<TrackedPosition, number[]>;
}

export async function buildVolatilityContext(season: number): Promise<VolatilityContext> {
  const { rows } = await Datasets.playerStats();

  const byPlayer = new Map<string, { position: TrackedPosition; vals: number[] }>();
  const byTeamByPosWeek: Record<TrackedPosition, Map<string, Map<number, number>>> = {
    WR: new Map(),
    RB: new Map(),
    QB: new Map(),
    TE: new Map(),
  };

  for (const row of rows) {
    if (Number(row.season) !== season || row.season_type !== 'REG') continue;
    const pos = row.position as TrackedPosition;
    if (!POSITIONS.includes(pos)) continue;
    const stat = statFromRow(pos, row);

    const pe = byPlayer.get(row.player_id) ?? { position: pos, vals: [] };
    pe.vals.push(stat);
    byPlayer.set(row.player_id, pe);

    const opp = normalizeTeam(row.opponent_team);
    const teamMap = byTeamByPosWeek[pos].get(opp) ?? new Map<number, number>();
    const wk = Number(row.week);
    teamMap.set(wk, (teamMap.get(wk) ?? 0) + stat);
    byTeamByPosWeek[pos].set(opp, teamMap);
  }

  const playerCv = new Map<string, number>();
  const playerCvByPosition: Record<TrackedPosition, number[]> = { WR: [], RB: [], QB: [], TE: [] };
  for (const [gsisId, e] of byPlayer) {
    const c = coefficientOfVariation(e.vals);
    if (c == null) continue;
    playerCv.set(gsisId, c);
    playerCvByPosition[e.position].push(c);
  }

  const teamAllowedCv: Record<TrackedPosition, Map<string, number>> = { WR: new Map(), RB: new Map(), QB: new Map(), TE: new Map() };
  const teamAllowedCvByPosition: Record<TrackedPosition, number[]> = { WR: [], RB: [], QB: [], TE: [] };
  for (const pos of POSITIONS) {
    for (const [team, weekMap] of byTeamByPosWeek[pos]) {
      const c = coefficientOfVariation([...weekMap.values()]);
      if (c == null) continue;
      teamAllowedCv[pos].set(team, c);
      teamAllowedCvByPosition[pos].push(c);
    }
  }

  return { playerCv, playerCvByPosition, teamAllowedCv, teamAllowedCvByPosition };
}

/** 1st, 2nd, 3rd, 11th, 21st... — the detail text used to print "82th", "1th". */
function ordinal(n: number): string {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  const suffix = n % 10 === 1 ? 'st' : n % 10 === 2 ? 'nd' : n % 10 === 3 ? 'rd' : 'th';
  return `${n}${suffix}`;
}

export type VolatilityTier = 'Boom/Bust' | 'Swingy' | 'Moderate' | 'Steady';

export interface VolatilityRead {
  tier: VolatilityTier;
  label: string;
  combinedPercentile: number;
  playerPercentile: number | null;
  matchupPercentile: number | null;
  detail: string;
}

const TIER_LABEL: Record<VolatilityTier, string> = {
  'Boom/Bust': 'Boom/Bust',
  Swingy: 'Swingy',
  Moderate: 'Moderate',
  Steady: 'Steady',
};

/** Weighted toward the player's OWN week-to-week volatility (the dominant signal for "is this
 * player boom/bust by nature"), with the opponent's own inconsistency allowing to the position as
 * a secondary input — not a directional lean (favorable/unfavorable), a read on how wide the range
 * of outcomes is. */
export function volatilityRead(ctx: VolatilityContext, gsisId: string, position: TrackedPosition, opponent: string): VolatilityRead {
  const myCv = ctx.playerCv.get(gsisId) ?? null;
  const oppCv = ctx.teamAllowedCv[position].get(normalizeTeam(opponent)) ?? null;

  const playerPercentile = myCv != null ? percentileRank(ctx.playerCvByPosition[position], myCv, true) : null;
  const matchupPercentile = oppCv != null ? percentileRank(ctx.teamAllowedCvByPosition[position], oppCv, true) : null;

  const parts: { v: number; w: number }[] = [];
  if (playerPercentile != null) parts.push({ v: playerPercentile, w: 0.65 });
  if (matchupPercentile != null) parts.push({ v: matchupPercentile, w: 0.35 });
  const totalW = parts.reduce((s, p) => s + p.w, 0);
  const combined = totalW > 0 ? Math.round((parts.reduce((s, p) => s + p.v * p.w, 0) / totalW) * 10) / 10 : 50;

  let tier: VolatilityTier;
  if (combined >= 75) tier = 'Boom/Bust';
  else if (combined >= 55) tier = 'Swingy';
  else if (combined >= 30) tier = 'Moderate';
  else tier = 'Steady';

  const detailParts: string[] = [];
  if (playerPercentile != null) detailParts.push(`own week-to-week swing: ${ordinal(Math.round(playerPercentile))} percentile at ${position}`);
  if (matchupPercentile != null) detailParts.push(`${opponent}'s own inconsistency allowing to ${position}: ${ordinal(Math.round(matchupPercentile))} percentile`);
  const detail = detailParts.length > 0 ? detailParts.join('; ') + '.' : 'Not enough games yet to read volatility.';

  return { tier, label: TIER_LABEL[tier], combinedPercentile: combined, playerPercentile, matchupPercentile, detail };
}

/** Per-stat projection width, driven by this player's own real game-to-game spread for that exact
 * stat — not a fixed percentage, but compressed hard so the range reads as a tight, confident
 * prediction (+/-2-5%) rather than a wide statistical interval. A boom/bust player's range is
 * still a bit wider than a steady one's, just never dramatically so in absolute terms — most of
 * the differentiation between a favorable/unfavorable game now lives in the matchup-adjusted
 * midpoint itself (percentileToMultiplier), not in how wide the band around it is. */
export function spreadFromCv(cv: number | null, fallback = 0.03): number {
  if (cv == null) return fallback;
  return Math.max(0.02, Math.min(0.05, cv * 0.07));
}
