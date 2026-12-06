/**
 * The projection model's tunable parts in one place, shared by the live pipeline
 * (generate-player-data / update-injuries) and the backtest, so a backtested setting is exactly
 * what ships. Everything here is plain arithmetic on real per-game stats — no sportsbook lines.
 *
 * MODEL is what the live pipeline uses. LEGACY_MODEL reproduces the projections as they were
 * before the December backtest, kept so the backtest can always show before vs after.
 */
import { CsvRow, num } from '../lib/csv';
import { normalizeTeam } from '../lib/teams';
import { GameLine } from './history';
import { CompositeResult, ScoreComponent, compositeLean } from './util';

export type Pos = 'WR' | 'RB' | 'QB' | 'TE';

export type ComponentKind =
  | 'oppThis'
  | 'oppLast'
  | 'oline'
  | 'passRush'
  | 'ownCareer'
  | 'qbCareer'
  | 'usage'
  | 'injury'
  | 'other';

/** Which factor a component is, from its label (the analyzers' labels are stable). */
export function componentKind(c: Pick<ScoreComponent, 'label'>): ComponentKind {
  const l = c.label;
  if (/^Injury status/.test(l)) return 'injury';
  if (/^Usage trend/.test(l)) return 'usage';
  if (/O-line/.test(l)) return 'oline';
  if (/pass rush production/.test(l)) return 'passRush';
  if (/defense vs (WR|TE|RB|QB) — this season$/.test(l)) return 'oppThis';
  if (/defense vs (WR|TE|RB|QB) — last season$/.test(l)) return 'oppLast';
  if (/ defense — career$/.test(l)) return 'qbCareer';
  if (/ — career$/.test(l)) return 'ownCareer';
  return 'other';
}

export interface BaselineCfg {
  /** Games-ago half-life for the recency weighting; Infinity = a flat season average. */
  halfLife: number;
  /** 0-1: how far to pull the player's own average toward the average regular at the position. */
  pull: number;
}

export interface ModelParams {
  name: string;
  /** Per-position weight overrides by factor kind; a kind left out keeps the analyzer's weight,
   * 0 drops the factor entirely. */
  weights: Record<Pos, Partial<Record<ComponentKind, number>>>;
  /** How hard the combined factor score moves a projection: mid = base * (1 + slope*(score-50)/50). */
  slope: Record<Pos, number>;
  baseline: Record<Pos, BaselineCfg>;
  /** Receiving yards from volume: recent targets x the player's season yards per target. */
  volumeRecYards: boolean;
  /** Exponent on the yards-based defense factor (how much players at the position beat or miss
   * their own averages against this defense); 0 turns it off. */
  defenseStrength: number;
  /** Drop the fantasy-points "this season's defense" factor when the yards-based one is used. */
  defenseReplacesOppThis: boolean;
  tdModel: 'rate' | 'redZone' | 'blend';
  /** 0-1: pull of a player's own TD rate toward the position average for the anytime-TD chance. */
  tdPull: number;
  /** 0-1 per position: how far receiving yards and longest reception move toward what the
   * player's air yards (how far downfield he's targeted) imply at the league's yards per air yard. */
  airYardsBlend: Partial<Record<Pos, number>>;
  /** Multiplier on receptions when the team's starting QB is out, per position. */
  qbOutReceptions: Partial<Record<Pos, number>>;
}

const ALL_POS: Pos[] = ['WR', 'RB', 'QB', 'TE'];
const each = <T>(v: T): Record<Pos, T> => ({ WR: v, RB: v, QB: v, TE: v });

export const LEGACY_MODEL: ModelParams = {
  name: 'legacy',
  weights: each({}),
  slope: each(0.3),
  baseline: each({ halfLife: 4, pull: 0 }),
  volumeRecYards: false,
  defenseStrength: 0,
  defenseReplacesOppThis: false,
  tdModel: 'rate',
  tdPull: 0.5,
  airYardsBlend: {},
  qbOutReceptions: {},
};

/** Backtest-tuned weights (December): factors that pointed the wrong way over weeks 4-13 are
 * dropped (career vs this opponent, O-line, the QB's career vs this defense), last season's
 * defense counts more, and the matchup moves projections less. */
const TUNED_WEIGHTS: Record<Pos, Partial<Record<ComponentKind, number>>> = {
  WR: { ownCareer: 0, oline: 0, qbCareer: 0, oppLast: 3, oppThis: 2 },
  TE: { ownCareer: 0, oline: 0, qbCareer: 0, oppLast: 3, oppThis: 2 },
  RB: { ownCareer: 0, oline: 0, qbCareer: 0, oppLast: 3, oppThis: 3 },
  QB: { ownCareer: 0, oline: 0, qbCareer: 0, oppLast: 3, oppThis: 1 },
};

export const TUNED_BASE: Omit<ModelParams, 'name'> = {
  weights: TUNED_WEIGHTS,
  slope: { WR: 0.2, TE: 0.2, RB: 0.2, QB: 0.1 },
  baseline: {
    WR: { halfLife: Infinity, pull: 0.2 },
    TE: { halfLife: Infinity, pull: 0 },
    RB: { halfLife: 4, pull: 0 },
    QB: { halfLife: 4, pull: 0.25 },
  },
  volumeRecYards: false,
  defenseStrength: 0,
  defenseReplacesOppThis: false,
  tdModel: 'rate',
  tdPull: 0.5,
  airYardsBlend: {},
  qbOutReceptions: {},
};

/** The December model before the game-context study (kept so the backtest can show before/after). */
export const VOLUME_MODEL: ModelParams = {
  ...TUNED_BASE,
  name: 'tuned+volume',
  volumeRecYards: true,
  defenseStrength: 0,
  tdModel: 'blend',
};

/** The live model, chosen from the backtest variants (backtest.ts / backtest-compare.ts, weeks
 * 4-13): tuned weights + volume-based receiving yards beat the old model in both halves of the
 * season for QB and WR. The yards-based defense factor is built but OFF (strength 0) — stacked on
 * the tuned weights it made QB and WR projections worse. The anytime-TD chance blends the TD-rate
 * and red-zone-opportunity estimates (the best-calibrated of the three).
 *
 * Game-context study (research/context-study*.ts, weeks 4-8 vs 9-13): two factors cut misses in
 * both halves and are on — a WR's catches drop ~8% when his starting QB is out (TEs and RBs: no
 * reliable change), and TE receiving yards / longest catch blend 30% toward what his air yards
 * imply. Game script (team strength gap), pace (plays run and faced) and the opponent's top
 * cornerback being out did not improve projections and are left out. */
export const MODEL: ModelParams = {
  ...VOLUME_MODEL,
  name: 'tuned+volume+context',
  airYardsBlend: { TE: 0.3 },
  qbOutReceptions: { WR: 0.92 },
};

/** Re-weights (and drops) a result's factors per the model, then recombines the score. Injury
 * components pass through untouched — an Out player's weight-0 note still shows. */
export function applyModelWeights(
  result: CompositeResult,
  pos: Pos,
  params: ModelParams,
  defenseFactorAvailable: boolean,
): CompositeResult {
  const w = params.weights[pos] ?? {};
  const comps: ScoreComponent[] = [];
  for (const c of result.components) {
    const kind = componentKind(c);
    if (kind === 'injury') {
      comps.push(c);
      continue;
    }
    if (kind === 'oppThis' && params.defenseReplacesOppThis && defenseFactorAvailable) continue;
    const weight = kind in w ? (w[kind] as number) : c.weight;
    if (weight <= 0) continue;
    comps.push(weight === c.weight ? c : { ...c, weight });
  }
  return compositeLean(comps);
}

// ---- shared game-log helpers (used by realStats and projectionContext) ----

export function rowToGameLine(row: CsvRow): GameLine {
  return {
    season: Number(row.season),
    week: Number(row.week),
    opponent: normalizeTeam(row.opponent_team),
    team: normalizeTeam(row.recent_team),
    statline: {
      targets: num(row, 'targets') ?? 0,
      receptions: num(row, 'receptions') ?? 0,
      recYards: num(row, 'receiving_yards') ?? 0,
      recTd: num(row, 'receiving_tds') ?? 0,
      carries: num(row, 'carries') ?? 0,
      rushYards: num(row, 'rushing_yards') ?? 0,
      rushTd: num(row, 'rushing_tds') ?? 0,
      attempts: num(row, 'attempts') ?? 0,
      passYards: num(row, 'passing_yards') ?? 0,
      passTd: num(row, 'passing_tds') ?? 0,
      interceptions: num(row, 'interceptions') ?? 0,
      rzTargets: num(row, 'rz_targets') ?? 0,
      rzCarries: num(row, 'rz_carries') ?? 0,
      completions: num(row, 'completions') ?? 0,
      longestRec: num(row, 'longest_rec') ?? 0,
      longestRush: num(row, 'longest_rush') ?? 0,
      longestPass: num(row, 'longest_pass') ?? 0,
      airYards: num(row, 'air_yards') ?? 0,
    },
    pprPoints: num(row, 'fantasy_points_ppr') ?? 0,
  };
}

/** Recency-weighted per-game average: a game N games ago counts 0.5^(N/halfLife) as much as the
 * latest one (Infinity = flat average). Rounded to 0.1 like every displayed baseline. */
export function recentAvg(games: GameLine[], pick: (g: GameLine) => number, halfLife = 4): number {
  if (games.length === 0) return 0;
  const ordered = [...games].sort((a, b) => a.week - b.week);
  const n = ordered.length;
  let weightedSum = 0;
  let totalWeight = 0;
  ordered.forEach((g, i) => {
    const weight = Number.isFinite(halfLife) ? Math.pow(0.5, (n - 1 - i) / halfLife) : 1;
    weightedSum += pick(g) * weight;
    totalWeight += weight;
  });
  return Math.round((weightedSum / totalWeight) * 10) / 10;
}

/** A "regular" at the position — the players whose numbers anyone would actually bet on. Same
 * thresholds the backtest scores with, so the position averages a baseline is pulled toward are
 * averages of real contributors, not backups. */
export function isRegular(pos: Pos, games: GameLine[]): boolean {
  if (games.length < 3) return false;
  if (pos === 'QB') return recentAvg(games, (g) => g.statline.attempts) >= 20;
  if (pos === 'RB') return recentAvg(games, (g) => g.statline.carries) >= 8 || recentAvg(games, (g) => g.statline.recYards) >= 25;
  return recentAvg(games, (g) => g.statline.recYards) >= 30;
}

export const POSITIONS = ALL_POS;
