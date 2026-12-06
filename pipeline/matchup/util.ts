/** Percentile rank of `value` within `values`, in [0,100]. */
export function percentileRank(values: number[], value: number, higherIsBetter = true): number {
  if (values.length === 0) return 50;
  let countBelow = 0;
  let countEqual = 0;
  for (const v of values) {
    if (v < value) countBelow++;
    else if (v === value) countEqual++;
  }
  const pct = ((countBelow + 0.5 * countEqual) / values.length) * 100;
  return higherIsBetter ? pct : 100 - pct;
}

export type Tier = 'Elite' | 'Good' | 'Average' | 'Below Average' | 'Poor';

export function tierFromPercentile(pct: number): Tier {
  if (pct >= 80) return 'Elite';
  if (pct >= 60) return 'Good';
  if (pct >= 40) return 'Average';
  if (pct >= 20) return 'Below Average';
  return 'Poor';
}

/**
 * Phrases an "allowed to position" Tier (opponentAllowed.ts's percentileAgainstPosition: higher =
 * this defense allows MORE production = a more favorable matchup) in plain matchup-direction
 * words. Reusing the bare Elite/Good/.../Poor label here reads backwards — "Below Average" sounds
 * like a knock on the defense (implying a weak defense, a good matchup), when the tier is actually
 * built the other way: it already IS the matchup read, so "Below Average" means a below-average
 * (tough) matchup, not a below-average defense. Spell out the direction instead of reusing the tier
 * word, so there's nothing left to misread.
 */
export function allowedTierMatchupPhrase(tier: Tier): string {
  if (tier === 'Elite') return 'a great matchup';
  if (tier === 'Good') return 'a good matchup';
  if (tier === 'Average') return 'an even matchup';
  if (tier === 'Below Average') return 'a tough matchup';
  return 'a very tough matchup';
}

export interface ScoreComponent {
  label: string;
  /** 0-100, higher = more favorable for the fantasy player being evaluated. */
  percentile: number;
  weight: number;
  detail: string;
  sampleSize?: number;
  /** Set only on the one component a client can swap out for a specific opposing defender's own
   * numbers instead of the team-wide average — the grid's player-vs-player drill-down.
   * 'oppAllowed' = WR/TE's team pass-defense-vs-position rate, swappable for a specific
   * cornerback or LB/S coverage defender; 'passRush' = RB/QB's team pass rush production,
   * swappable for a specific pass rusher. RB's run-defense and QB's pass-defense components are
   * deliberately left untagged — both are team-wide blends with no single individual defender's
   * stat to swap them for. */
  key?: 'oppAllowed' | 'passRush';
}

export type Lean = 'Strong Start' | 'Start' | 'Flex' | 'Bench' | 'Avoid';

export function leanFromPercentile(pct: number): Lean {
  if (pct >= 75) return 'Strong Start';
  if (pct >= 58) return 'Start';
  if (pct >= 42) return 'Flex';
  if (pct >= 25) return 'Bench';
  return 'Avoid';
}

export interface CompositeResult {
  lean: Lean;
  score: number;
  components: ScoreComponent[];
}

/** A transparent weighted average of component percentiles — every input stays visible, this never hides behind one opaque number. */
export function compositeLean(components: ScoreComponent[]): CompositeResult {
  const totalWeight = components.reduce((s, c) => s + c.weight, 0);
  const score =
    totalWeight > 0 ? components.reduce((s, c) => s + c.percentile * c.weight, 0) / totalWeight : 50;
  return { lean: leanFromPercentile(score), score: Math.round(score * 10) / 10, components };
}

/** Folds one more component into an already-computed result and recomputes the weighted score/lean from scratch. */
export function addComponent(result: CompositeResult, extra: ScoreComponent | null, prepend = false): CompositeResult {
  if (!extra) return result;
  return compositeLean(prepend ? [extra, ...result.components] : [...result.components, extra]);
}

export interface StatProjection {
  stat: string;
  label: string;
  unit?: string;
  baseline: number;
  low: number;
  mid: number;
  high: number;
  /** Unrounded pre-matchup baseline the mid/low/high were scaled from (recency-weighted average,
   * weather-adjusted where that applies), plus the effective range half-width and whether a
   * higher matchup score means FEWER of this stat (interceptions). Lets the client recompute the
   * same range for a different matchup score — the "Compare against" swap — without guessing. */
  midBaseline: number;
  spread: number;
  slope: number;
  inverted?: boolean;
  /** The player's typical (median-style) game at this projection — big games drag an average up,
   * so this sits below `mid` for most players. `typicalRatio` = typical / unrounded mid, so the
   * client can recompute it after a "Compare against" swap. */
  typical?: number;
  typicalRatio?: number;
  /** Extra amount added because a teammate is out (matchup/vacancy.ts), and the baseline the
   * range caps were measured against once that's included. */
  boost?: number;
  capBaseline?: number;
}

// Counting stats in the tens/hundreds (yards, attempts, carries) read as fake-precise shown to two
// decimal places ("189.08 yards") — round those to whole numbers. Low-count stats (TDs,
// interceptions) keep one decimal, since whole-number rounding would collapse e.g. 0.4 and 0.6 INT
// projections to the same "0".
export function roundStat(v: number): number {
  return Math.abs(v) >= 10 ? Math.round(v) : Math.round(v * 10) / 10;
}

// Same step size as roundStat, but rounding toward the baseline (up for a lower bound, down for
// an upper bound) instead of to the nearest value. A plain roundStat on a value sitting right at
// the +/-35% cap can round it a step further out — for a counting stat that step is a whole unit,
// and for a near-zero stat (e.g. a 0.2 projected TD) a single 0.1 step is itself half the
// baseline — so rounding to nearest can land the displayed number outside the cap it was just
// clamped to. Rounding inward instead only ever tightens the displayed range, never widens it.
function ceilStat(v: number): number {
  return Math.abs(v) >= 10 ? Math.ceil(v) : Math.ceil(v * 10) / 10;
}
function floorStat(v: number): number {
  return Math.abs(v) >= 10 ? Math.floor(v) : Math.floor(v * 10) / 10;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/**
 * Maps a 0-100 composite percentile to a multiplier on the player's own per-game baseline: 50
 * (a dead-average matchup) leaves the baseline unchanged, 0 and 100 scale it to roughly 70%/130%.
 * Same formula as the NHL/NBA/MLB scouting-report projects' projectStat — a transparent, fixed-
 * slope adjustment to a real per-game average, not a trained predictive model. Used for the
 * player-centric view's real-stat predictions (receiving yards, rushing yards, ...), never for
 * PPR/fantasy points — this project's other view (the cross-team grid) keeps its own
 * lean/score language separate from this.
 */
/** How hard the matchup score moves a projection: mid = baseline * (1 + slope * (pct-50)/50),
 * so 0.3 = the 0.7x-1.3x range described above. Exported on every projection so the client's
 * "Compare against" recompute uses the same number. */
export const MATCHUP_SLOPE = 0.3;

export function percentileToMultiplier(percentile: number, slope = MATCHUP_SLOPE): number {
  return 1 + slope * ((clamp(percentile, 0, 100) - 50) / 50);
}

/** `midBaseline`, when given, is used in place of `baseline` only for the mid/low/high math (e.g.
 * a weather-adjusted number for an outdoor game) — `baseline` itself still drives the displayed
 * "season" figure and the +/-35% guardrail, so a context adjustment doesn't masquerade as the
 * player's real per-game average. */
export function projectStat(
  stat: string,
  label: string,
  baseline: number,
  compositePct: number,
  spread = 0.15,
  midBaseline?: number,
  unit?: string,
  slope = MATCHUP_SLOPE,
): StatProjection {
  const mult = percentileToMultiplier(compositePct, slope);
  const mid = (midBaseline ?? baseline) * mult;
  const s = clamp(spread, 0.05, 0.3);
  // The matchup multiplier (0.7-1.3x) and the volatility spread can each push toward the same
  // edge — without a guardrail, a favorable matchup on a genuinely boom/bust player could compound
  // to +/-69% of the player's own season average, which stops looking like a prediction for THIS
  // player. Cap both edges to within 35% of their own raw baseline no matter how the two factors
  // combine; this only ever pulls an extreme edge in, never widens an already-tighter one.
  const rawLow = mid * (1 - s);
  const rawHigh = mid * (1 + s);
  // Cap against the baseline as it will actually be displayed, not the raw input — baseline
  // itself gets rounded for display, and capping against the pre-rounding value let the two
  // independently-rounded numbers (displayed baseline vs. displayed high/low) drift apart by more
  // than rounding noise should allow.
  const displayBaseline = roundStat(baseline);
  const capLow = displayBaseline * 0.65;
  const capHigh = displayBaseline * 1.35;
  const displayMid = roundStat(mid);

  // Round the clamped edges the normal (nearest) way first — rounding every edge inward (ceil
  // low, floor high) sounds safer but isn't: for a near-zero baseline a single display step can
  // be half the baseline's own value, and ceiling/flooring every edge can shove low above high
  // or past mid. Nearest-rounding keeps that case sane; it only needs a nudge back onto the
  // nearest in-bounds step on the rare edge that rounds past the cap itself.
  let low = roundStat(Math.max(0, rawLow, capLow));
  let high = roundStat(Math.min(rawHigh, capHigh));
  if (low < capLow) low = ceilStat(capLow);
  if (high > capHigh) high = floorStat(capHigh);
  // Never let a cap nudge push an edge past the midpoint (or, in turn, past the other edge).
  low = Math.min(low, displayMid);
  high = Math.max(high, displayMid);

  return {
    stat,
    label,
    unit,
    baseline: displayBaseline,
    low,
    mid: displayMid,
    high,
    midBaseline: Math.round((midBaseline ?? baseline) * 1000) / 1000,
    spread: s,
    slope,
  };
}
