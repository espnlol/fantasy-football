export interface ScoreComponent {
  label: string;
  percentile: number;
  weight: number;
  detail: string;
  sampleSize?: number;
}

export interface StatProjection {
  stat: string;
  label: string;
  unit?: string;
  baseline: number;
  low: number;
  mid: number;
  high: number;
}

export interface MatchupVerdict {
  components: ScoreComponent[];
  compositePercentile: number;
  projections: StatProjection[];
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

export function compositePercentile(components: ScoreComponent[]): number {
  const totalWeight = components.reduce((s, c) => s + c.weight, 0);
  if (totalWeight === 0) return 50;
  return components.reduce((s, c) => s + c.percentile * c.weight, 0) / totalWeight;
}

/**
 * Maps a 0-100 composite percentile to a multiplier on the player's own per-game baseline: 50
 * (a dead-average matchup) leaves the baseline unchanged, 0 and 100 scale it to roughly 70%/130%.
 * This is a transparent, fixed-slope adjustment to a real per-game average — not a trained
 * predictive model — the same spirit as a percentile bar, just expressed as a projected stat
 * range instead of a single score. See Methodology.
 */
export function percentileToMultiplier(percentile: number): number {
  return 0.7 + (clamp(percentile, 0, 100) / 100) * 0.6;
}

export function projectStat(stat: string, label: string, baseline: number, compositePct: number, unit?: string): StatProjection {
  const mult = percentileToMultiplier(compositePct);
  const mid = baseline * mult;
  return {
    stat,
    label,
    unit,
    baseline: round2(baseline),
    low: round2(mid * 0.8),
    mid: round2(mid),
    high: round2(mid * 1.2),
  };
}

/** Ranks `value` against a league-wide distribution as a 0-100 percentile. Set `higherIsBetter`
 * to false when a smaller raw value is the better outcome for the player being analyzed. */
export function percentileRank(value: number, distribution: number[], higherIsBetter = true): number {
  if (distribution.length === 0) return 50;
  const sorted = [...distribution].sort((a, b) => a - b);
  let countBelow = 0;
  for (const v of sorted) if (v < value) countBelow++;
  const pct = (countBelow / sorted.length) * 100;
  return higherIsBetter ? pct : 100 - pct;
}

export function buildVerdict(components: ScoreComponent[], projections: StatProjection[]): MatchupVerdict {
  return { components, compositePercentile: Math.round(compositePercentile(components) * 10) / 10, projections };
}
