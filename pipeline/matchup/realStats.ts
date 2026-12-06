import { Datasets } from '../lib/datasets';
import { GameLine } from './history';
import { StatProjection, projectStat, percentileToMultiplier, roundStat } from './util';
import { coefficientOfVariation, spreadFromCv } from './volatility';
import { GameWeather, passingEfficiencyMultiplier, rainMultiplier } from '../lib/weather';
import { LEGACY_MODEL, ModelParams, Pos, recentAvg, rowToGameLine } from './model';
import { ProjectionContext, TYPICAL_SHRINK_GAMES, peerMean } from './projectionContext';
import { VolumeBoost, boostDelta } from './vacancy';

export { recentAvg };

/** Every one of a player's own regular-season games this season, any opponent — the baseline a
 * real-stat prediction scales (as opposed to playerVsOpponentHistory, which is filtered to one
 * specific opponent). */
export async function seasonGameLog(gsisId: string, season: number): Promise<GameLine[]> {
  const { rows } = await Datasets.playerStats();
  const games: GameLine[] = [];
  for (const row of rows) {
    if (row.player_id !== gsisId) continue;
    if (Number(row.season) !== season || row.season_type !== 'REG') continue;
    games.push(rowToGameLine(row));
  }
  games.sort((a, b) => a.week - b.week);
  return games;
}

/** This exact stat's own game-to-game spread (not the position's single caliber metric) — a
 * player can have a steady target share but spiky yards, so each projected stat gets its own
 * boom/bust-calibrated range instead of one width applied everywhere. */
function spread(games: GameLine[], pick: (g: GameLine) => number): number {
  return spreadFromCv(coefficientOfVariation(games.map(pick)));
}

/** The one real-stat metric this project uses as a position's "caliber" ranking — receiving
 * yards for WR/TE, scrimmage yards for RB, passing yards for QB. Not a fantasy-points metric. */
export function caliberMetric(position: Pos, games: GameLine[]): number {
  if (position === 'WR' || position === 'TE') return recentAvg(games, (g) => g.statline.recYards);
  if (position === 'RB') return recentAvg(games, (g) => g.statline.rushYards + g.statline.recYards);
  return recentAvg(games, (g) => g.statline.passYards);
}

interface StatDef {
  stat: string;
  label: string;
  pick: (g: GameLine) => number;
  /** A favorable matchup means FEWER of this (interceptions). */
  inverted?: boolean;
  /** Has a yards-based defense factor (projectionContext.DEFENSE_FACTOR_STATS). */
  defense?: boolean;
  /** Gets a "typical game" number. */
  typical?: boolean;
  /** Passing-dependent: takes the wind/cold adjustment. */
  weather?: boolean;
}

const s = (stat: keyof GameLine['statline']) => (g: GameLine) => g.statline[stat] ?? 0;
const rushRec = (g: GameLine) => g.statline.rushYards + g.statline.recYards;
const passRush = (g: GameLine) => g.statline.passYards + g.statline.rushYards;
/** Order = tile order on the card. The common player-prop markets, all from real box scores. */
const STAT_DEFS: Record<Pos, StatDef[]> = {
  WR: [
    { stat: 'receptions', label: 'Receptions', pick: s('receptions'), defense: true, typical: true },
    { stat: 'recYards', label: 'Receiving yards', pick: s('recYards'), defense: true, typical: true, weather: true },
    { stat: 'longestRec', label: 'Longest reception', pick: s('longestRec'), typical: true, weather: true },
    { stat: 'recTd', label: 'Receiving TDs', pick: s('recTd') },
  ],
  TE: [
    { stat: 'receptions', label: 'Receptions', pick: s('receptions'), defense: true, typical: true },
    { stat: 'recYards', label: 'Receiving yards', pick: s('recYards'), defense: true, typical: true, weather: true },
    { stat: 'longestRec', label: 'Longest reception', pick: s('longestRec'), typical: true, weather: true },
    { stat: 'recTd', label: 'Receiving TDs', pick: s('recTd') },
  ],
  RB: [
    { stat: 'carries', label: 'Carries', pick: s('carries'), defense: true, typical: true },
    { stat: 'rushYards', label: 'Rushing yards', pick: s('rushYards'), defense: true, typical: true },
    { stat: 'receptions', label: 'Receptions', pick: s('receptions'), typical: true },
    { stat: 'recYards', label: 'Receiving yards', pick: s('recYards'), defense: true, typical: true, weather: true },
    { stat: 'rushRecYards', label: 'Rush + rec yards', pick: rushRec, typical: true },
    { stat: 'longestRush', label: 'Longest rush', pick: s('longestRush'), typical: true },
    { stat: 'totalTd', label: 'Total TDs', pick: (g) => g.statline.rushTd + g.statline.recTd },
  ],
  QB: [
    { stat: 'attempts', label: 'Pass attempts', pick: s('attempts'), defense: true, typical: true },
    { stat: 'completions', label: 'Completions', pick: s('completions'), typical: true },
    { stat: 'passYards', label: 'Passing yards', pick: s('passYards'), defense: true, typical: true, weather: true },
    { stat: 'rushYards', label: 'Rushing yards', pick: s('rushYards'), typical: true },
    { stat: 'passRushYards', label: 'Pass + rush yards', pick: passRush, typical: true, weather: true },
    { stat: 'longestPass', label: 'Longest completion', pick: s('longestPass'), typical: true, weather: true },
    { stat: 'passTd', label: 'Passing TDs', pick: s('passTd') },
    // A favorable matchup (high score) should project FEWER picks: fed the inverted score.
    { stat: 'interceptions', label: 'Interceptions', pick: s('interceptions'), inverted: true },
  ],
};

/** Receiving yards from volume: recent targets x the player's season yards per target. Targets
 * are steadier week to week than yards, so this tracks a role better than the yards average. */
function volumeRecYards(games: GameLine[], halfLife: number): number {
  const targets = games.reduce((t, g) => t + g.statline.targets, 0);
  if (targets <= 0) return recentAvg(games, s('recYards'), halfLife);
  const yardsPerTarget = games.reduce((t, g) => t + g.statline.recYards, 0) / targets;
  return recentAvg(games, s('targets'), halfLife) * yardsPerTarget;
}

function modelBaseline(position: Pos, def: StatDef, games: GameLine[], params: ModelParams, ctx?: ProjectionContext): number {
  const cfg = params.baseline[position];
  const useVolume = params.volumeRecYards && def.stat === 'recYards';
  const baseOf = (g: GameLine[]) => (useVolume ? volumeRecYards(g, cfg.halfLife) : recentAvg(g, def.pick, cfg.halfLife));
  const own = baseOf(games);
  if (!cfg.pull || !ctx) return own;
  const peer = peerMean(ctx, position, `${def.stat}|${cfg.halfLife}|${useVolume}`, baseOf);
  return own * (1 - cfg.pull) + peer * cfg.pull;
}

function median(xs: number[]): number {
  const v = [...xs].sort((a, b) => a - b);
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

/** This player's typical game as a share of his average, shrunk toward the position's. */
function typicalRatioFor(position: Pos, def: StatDef, games: GameLine[], ctx: ProjectionContext): number | null {
  const posRatio = ctx.typicalRatio[position][def.stat];
  if (posRatio == null) return null;
  const vals = games.map(def.pick);
  const mean = vals.reduce((t, v) => t + v, 0) / (vals.length || 1);
  const own = vals.length >= 3 && mean > 0 ? median(vals) / mean : posRatio;
  const n = vals.length;
  return (n * own + TYPICAL_SHRINK_GAMES * posRatio) / (n + TYPICAL_SHRINK_GAMES);
}

export interface ProjectionOptions {
  ctx: ProjectionContext;
  params: ModelParams;
  opponent: string;
  /** Extra carries/attempts because a teammate is out this week. */
  boost?: VolumeBoost;
  /** 0-1: how surely the team's starting QB misses this game (Out 1, Doubtful 0.75). */
  qbOut?: number;
}

/** Game-context multiplier for one stat: air yards (receiving yards / longest reception) and the
 * starting QB being out (receptions). 1 when neither applies. */
function contextMultiplier(position: Pos, stat: string, games: GameLine[], params: ModelParams, opts?: ProjectionOptions): number {
  let m = 1;
  const blend = params.airYardsBlend[position] ?? 0;
  const ypay = opts?.ctx.yardsPerAirYard ?? 0;
  if (blend > 0 && ypay > 0 && (stat === 'recYards' || stat === 'longestRec')) {
    const air = games.reduce((t, g) => t + (g.statline.airYards ?? 0), 0);
    const yds = games.reduce((t, g) => t + g.statline.recYards, 0);
    if (air > 0 && yds > 0) m *= 1 - blend + blend * ((air * ypay) / yds);
  }
  const qbOutMult = params.qbOutReceptions[position];
  if (qbOutMult != null && opts?.qbOut && stat === 'receptions') m *= 1 - (1 - qbOutMult) * opts.qbOut;
  return m;
}

/**
 * Per-game real-stat projections for the position's headline counting stats. The model's
 * baseline (its own average, optionally from volume and pulled toward the position average),
 * times the yards-based defense factor, times weather, then nudged by the combined factor score
 * — see model.ts. Without `opts` this is the pre-backtest (legacy) projection.
 */
export function projectRealStats(
  position: Pos,
  games: GameLine[],
  compositePct: number,
  weather?: GameWeather | null,
  opts?: ProjectionOptions,
): StatProjection[] {
  const params = opts?.params ?? LEGACY_MODEL;
  const ctx = opts?.ctx;
  const windChillMult = passingEfficiencyMultiplier(weather ?? null);
  const slope = params.slope[position];
  const defense = ctx && opts && params.defenseStrength > 0 ? ctx.defense[position].get(opts.opponent) : undefined;

  return STAT_DEFS[position].map((def) => {
    const displayBaseline = recentAvg(games, def.pick);
    const factor = def.defense && defense?.[def.stat] ? defense[def.stat]!.factor : 1;
    const delta = boostDelta(def.stat, opts?.boost, games);
    const midBaseline =
      (modelBaseline(position, def, games, params, ctx) + delta) *
      Math.pow(factor, params.defenseStrength) *
      (def.weather ? windChillMult : 1) *
      rainMultiplier(def.stat, weather ?? null) *
      contextMultiplier(position, def.stat, games, params, opts);
    const pct = def.inverted ? 100 - compositePct : compositePct;
    // With a teammate out, the range caps are measured against the bigger workload, while the
    // "recent X/gm" label keeps showing the player's own real average.
    const p: StatProjection = projectStat(def.stat, def.label, displayBaseline + delta, pct, spread(games, def.pick), midBaseline, undefined, slope);
    if (delta > 0) {
      p.capBaseline = p.baseline;
      p.baseline = roundStat(displayBaseline);
      p.boost = roundStat(delta);
    }
    if (def.inverted) p.inverted = true;
    if (def.typical && ctx) {
      const ratio = typicalRatioFor(position, def, games, ctx);
      if (ratio != null) {
        const rawMid = midBaseline * percentileToMultiplier(pct, slope);
        p.typical = roundStat(rawMid * ratio);
        p.typicalRatio = Math.round(ratio * 1000) / 1000;
      }
    }
    return p;
  });
}

export interface AnytimeTd {
  /** Chance of at least one TD, 0-100. */
  pct: number;
  /** Expected TDs before the matchup nudge, and the slope — lets the client redo the nudge. */
  lambdaBase: number;
  slope: number;
  model: ModelParams['tdModel'];
}

/** Chance of scoring at least one TD (WR/TE: receiving, RB: rushing or receiving), from the
 * player's TD rate pulled toward the position's, his red-zone opportunities, or a blend. */
export function anytimeTdChance(position: Pos, games: GameLine[], compositePct: number, opts: ProjectionOptions): AnytimeTd | null {
  if (position === 'QB' || games.length === 0) return null;
  const { ctx, params } = opts;
  const tdPick = position === 'RB' ? (g: GameLine) => g.statline.rushTd + g.statline.recTd : s('recTd');
  const rate = (1 - params.tdPull) * recentAvg(games, tdPick) + params.tdPull * ctx.tdRate[position];
  const rzOpp = recentAvg(games, (g) => (g.statline.rzTargets ?? 0) + (g.statline.rzCarries ?? 0));
  const redZone = (0.7 * rzOpp + 0.3 * ctx.rzOppMean[position]) * ctx.rzConversion[position];
  let lambdaBase = params.tdModel === 'rate' ? rate : params.tdModel === 'redZone' ? redZone : (rate + redZone) / 2;
  if (opts.boost?.carries) {
    // More of the workload = proportionally more scoring chances.
    const looks = recentAvg(games, (g) => g.statline.carries + g.statline.targets);
    lambdaBase *= 1 + opts.boost.carries / Math.max(1, looks);
  }
  const slope = params.slope[position];
  const lambda = lambdaBase * percentileToMultiplier(compositePct, slope);
  return { pct: Math.round((1 - Math.exp(-lambda)) * 1000) / 10, lambdaBase: Math.round(lambdaBase * 1000) / 1000, slope, model: params.tdModel };
}
