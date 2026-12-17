/**
 * NBA Player Predictor model: projected minutes x the player's per-minute rates, adjusted for the
 * opponent (what it allows to the player's position, per possession), the opponent's pace, home
 * court and a back-to-back — every factor from this season's own box scores, no sportsbook lines.
 * Shared by the backtest and the live generator so a backtested setting is exactly what ships.
 */
import { PlayerGame, PlayerLog, PosGroup, SeasonData, StatKey, TeamGame } from './data';

export const PROJ_STATS = ['min', 'pts', 'reb', 'ast', 'fg3m', 'stl', 'blk', 'tov'] as const;
export type ProjStat = (typeof PROJ_STATS)[number];
export const COMBOS: Record<string, ProjStat[]> = { pra: ['pts', 'reb', 'ast'], pr: ['pts', 'reb'], pa: ['pts', 'ast'], ra: ['reb', 'ast'], stocks: ['stl', 'blk'] };
export const RATE_STATS = PROJ_STATS.filter((s) => s !== 'min') as Exclude<ProjStat, 'min'>[];
const POS: PosGroup[] = ['G', 'F', 'C'];
const DAY = 86_400_000;

export interface Params {
  name: string;
  /** Recency half-life (games) for projected minutes. */
  minHalfLife: number;
  /** How many of his latest games feed projected minutes. */
  minWindow: number;
  /** Recency half-life (games) for per-minute rates; Infinity = flat season rate. */
  rateHalfLife: number;
  /** Minutes of "prior" (his last-season rate) blended into per-minute rates. */
  priorMinutes: number;
  /** Players without a usable last season get the position's rate as the prior. */
  posPrior: boolean;
  /** Exponent on the opponent's allowed-to-position factor (0 = off). */
  defWeight: number;
  /** Pseudo-games of league average mixed into each team's allowed-to-position numbers. */
  defShrinkGames: number;
  /** Exponent on the opponent's pace factor (0 = off). */
  paceWeight: number;
  /** Multiplier on rate stats at home (1 = off); away gets the inverse. */
  homeMult: number;
  /** Multiplier on minutes on the second night of a back-to-back (1 = off). */
  b2bMinMult: number;
  /** Teammates out: per stat, mean x (a + bSame * minutes out at his position + bOther * other
   * minutes out), minutes out = the missing regulars' recent minutes per game, capped at 96. */
  vacancy: Partial<Record<ProjStat, [number, number, number]>> | null;
}

export const BASE: Params = {
  name: 'base',
  minHalfLife: 5,
  minWindow: 15,
  rateHalfLife: Infinity,
  priorMinutes: 0,
  posPrior: false,
  defWeight: 0,
  defShrinkGames: 10,
  paceWeight: 0,
  homeMult: 1,
  b2bMinMult: 1,
  vacancy: null,
};

/** Fitted on 2025-26 (least squares, actual vs projection), checked on 2026-27: see backtest.ts. */
export const VACANCY_FIT: Partial<Record<ProjStat, [number, number, number]>> = {
  pts: [0.9391, 0.0026, 0.0019],
  reb: [0.9484, 0.0014, 0.0012],
  ast: [0.9711, 0.0021, 0.0009],
  fg3m: [0.9458, 0.0016, 0.0011],
  stl: [0.9179, 0.0011, 0.0011],
  blk: [0.925, 0.001, 0.0007],
  tov: [0.9127, 0.003, 0.0016],
};
export const VACANCY_CAP = 96;

// ---------- league / team context as of a date ----------

export interface Context {
  season: number;
  asOf: number;
  leaguePace: number;
  pace: Map<string, { poss: number; games: number }>;
  /** Per position: league stat per possession (each game counted from the defense's side). */
  leagueRate: Record<PosGroup, Record<StatKey, number>>;
  /** Per team: stat allowed to each position, summed, and the possessions those games had. */
  allowed: Map<string, { poss: number; games: number; byPos: Record<PosGroup, Record<StatKey, number>> }>;
  /** Per position: league per-minute rate (fallback prior for players with no history). */
  posPerMin: Record<PosGroup, Record<StatKey, number>>;
}

const zeroStats = (): Record<StatKey, number> => ({ min: 0, pts: 0, reb: 0, ast: 0, fg3m: 0, stl: 0, blk: 0, tov: 0, fga: 0, fta: 0, oreb: 0 });

export function buildContext(data: SeasonData, season: number, asOf: number): Context {
  const pace = new Map<string, { poss: number; games: number }>();
  const gamePoss = new Map<string, number>(); // `${gameId}|${team}` -> possessions
  let possSum = 0;
  let possN = 0;
  for (const [team, list] of data.teamGames) {
    let poss = 0;
    let games = 0;
    for (const g of list) {
      if (g.season !== season || g.date >= asOf) continue;
      poss += g.poss;
      games++;
      gamePoss.set(`${g.gameId}|${g.team}`, g.poss);
    }
    pace.set(team, { poss, games });
    possSum += poss;
    possN += games;
  }
  const leaguePace = possN ? possSum / possN : 100;
  const allowed = new Map<string, { poss: number; games: number; byPos: Record<PosGroup, Record<StatKey, number>> }>();
  const ensure = (t: string) => {
    let a = allowed.get(t);
    if (!a) allowed.set(t, (a = { poss: 0, games: 0, byPos: { G: zeroStats(), F: zeroStats(), C: zeroStats() } }));
    return a;
  };
  for (const [team, list] of data.teamGames) {
    for (const g of list) {
      if (g.season !== season || g.date >= asOf) continue;
      // The defense is g.opp's opponent... count possessions on the DEFENSE's ledger: team g.team
      // had g.poss possessions against defense g.opp.
      const a = ensure(g.opp);
      a.poss += g.poss;
      a.games++;
    }
    void team;
  }
  const leagueTot: Record<PosGroup, Record<StatKey, number>> = { G: zeroStats(), F: zeroStats(), C: zeroStats() };
  const posMin: Record<PosGroup, Record<StatKey, number>> = { G: zeroStats(), F: zeroStats(), C: zeroStats() };
  for (const p of data.players.values()) {
    for (const g of p.games) {
      if (g.season !== season || g.date >= asOf) continue;
      const a = ensure(g.opp);
      for (const k in g.s) {
        const key = k as StatKey;
        a.byPos[p.pos][key] += g.s[key];
        leagueTot[p.pos][key] += g.s[key];
        posMin[p.pos][key] += g.s[key];
      }
    }
  }
  const totalPoss = [...allowed.values()].reduce((s, a) => s + a.poss, 0) || 1;
  const leagueRate = { G: zeroStats(), F: zeroStats(), C: zeroStats() };
  const posPerMin = { G: zeroStats(), F: zeroStats(), C: zeroStats() };
  for (const pos of POS) {
    for (const k in leagueTot[pos]) {
      const key = k as StatKey;
      leagueRate[pos][key] = leagueTot[pos][key] / totalPoss;
      posPerMin[pos][key] = posMin[pos].min > 0 ? posMin[pos][key] / posMin[pos].min : 0;
    }
  }
  return { season, asOf, leaguePace, pace, leagueRate, allowed, posPerMin };
}

/** Opponent's allowed-to-position factor for one stat (1 = league average), shrunk. */
export function defenseFactor(ctx: Context, opp: string, pos: PosGroup, stat: StatKey, shrinkGames: number): number {
  const a = ctx.allowed.get(opp);
  const lr = ctx.leagueRate[pos][stat];
  if (!a || lr <= 0) return 1;
  const priorPoss = shrinkGames * ctx.leaguePace;
  const rate = (a.byPos[pos][stat] + lr * priorPoss) / (a.poss + priorPoss);
  return rate / lr;
}

/** Opponent pace relative to league (1 = average), shrunk with 5 pseudo-games. */
export function paceFactor(ctx: Context, opp: string): number {
  const p = ctx.pace.get(opp);
  if (!p) return 1;
  const k = 5;
  return (p.poss + ctx.leaguePace * k) / (p.games + k) / ctx.leaguePace;
}

// ---------- the player ----------

export interface GameSetup {
  opp: string;
  home: boolean;
  date: number;
  /** Played the day before (second night of a back-to-back). */
  b2b?: boolean;
  /** Recent minutes per game of regular teammates ruled out for this game, at his position group
   * and elsewhere (Out = full minutes; the caller weights Day-To-Day). */
  outSameMin?: number;
  outOtherMin?: number;
}

export interface Projection {
  minutes: number;
  /** Per stat (incl. combos): the projected average for this game. */
  mean: Record<string, number>;
  /** Pieces kept so the page / notes can explain it. */
  factors: { def: Partial<Record<ProjStat, number>>; pace: number; home: number; b2b: number; rates: Partial<Record<ProjStat, number>>; vacancy: Partial<Record<ProjStat, number>> };
}

function weightedMean(values: number[], halfLife: number): number {
  if (!values.length) return 0;
  let s = 0;
  let w = 0;
  const n = values.length;
  values.forEach((v, i) => {
    const wt = Number.isFinite(halfLife) ? Math.pow(0.5, (n - 1 - i) / halfLife) : 1;
    s += v * wt;
    w += wt;
  });
  return s / w;
}

/** Prior per-minute rate: his own last-season rate if he played 300+ minutes; otherwise the
 * position's (only when `posPrior` is on — a rookie's own few games are usually the better guide). */
function priorRate(prior: PlayerGame[], pos: PosGroup, stat: StatKey, ctx: Context, posPrior: boolean): number | null {
  const min = prior.reduce((s, g) => s + g.s.min, 0);
  if (min >= 300) return prior.reduce((s, g) => s + g.s[stat], 0) / min;
  return posPrior ? ctx.posPerMin[pos][stat] : null;
}

/**
 * Project one player's next game. `season` = his games this season before the game (oldest first);
 * `lastSeason` = last season's games (for the prior). Returns null if he has no minutes history.
 */
export function project(p: Pick<PlayerLog, 'pos'>, season: PlayerGame[], lastSeason: PlayerGame[], setup: GameSetup, ctx: Context, params: Params): Projection | null {
  const recent = season.slice(-params.minWindow);
  let minutes: number;
  if (recent.length >= 3) minutes = weightedMean(recent.map((g) => g.s.min), params.minHalfLife);
  else if (recent.length > 0 && lastSeason.length >= 10) {
    const last = weightedMean(lastSeason.slice(-params.minWindow).map((g) => g.s.min), params.minHalfLife);
    const cur = weightedMean(recent.map((g) => g.s.min), params.minHalfLife);
    minutes = (cur * recent.length + last * (3 - recent.length)) / 3;
  } else if (recent.length > 0) minutes = weightedMean(recent.map((g) => g.s.min), params.minHalfLife);
  else return null;
  const b2b = setup.b2b ? params.b2bMinMult : 1;
  minutes = minutes * b2b;
  const total = Math.min(VACANCY_CAP, (setup.outSameMin ?? 0) + (setup.outOtherMin ?? 0));
  const same = Math.min(total, setup.outSameMin ?? 0);
  const vac = (stat: ProjStat) => {
    const c = params.vacancy?.[stat];
    return c ? c[0] + c[1] * same + c[2] * (total - same) : 1;
  };

  const pace = Math.pow(paceFactor(ctx, setup.opp), params.paceWeight);
  const home = setup.home ? params.homeMult : 1 / params.homeMult;
  const mean: Record<string, number> = { min: minutes };
  const def: Partial<Record<ProjStat, number>> = {};
  const rates: Partial<Record<ProjStat, number>> = {};
  const n = season.length;
  for (const stat of RATE_STATS) {
    // Recency-weighted per-minute rate this season, plus a prior worth `priorMinutes` minutes.
    let sw = 0;
    let mw = 0;
    season.forEach((g, i) => {
      const wt = Number.isFinite(params.rateHalfLife) ? Math.pow(0.5, (n - 1 - i) / params.rateHalfLife) : 1;
      sw += g.s[stat] * wt;
      mw += g.s.min * wt;
    });
    const pr = priorRate(lastSeason, p.pos, stat, ctx, params.posPrior);
    const pm = pr == null ? 0 : params.priorMinutes;
    const rate = (sw + (pr ?? 0) * pm) / (mw + pm || 1);
    rates[stat] = rate;
    const d = params.defWeight > 0 ? Math.pow(defenseFactor(ctx, setup.opp, p.pos, stat, params.defShrinkGames), params.defWeight) : 1;
    def[stat] = d;
    mean[stat] = minutes * rate * d * pace * home * vac(stat);
  }
  for (const [combo, parts] of Object.entries(COMBOS)) mean[combo] = parts.reduce((s, k) => s + mean[k], 0);
  const vacancy: Partial<Record<ProjStat, number>> = {};
  for (const stat of RATE_STATS) vacancy[stat] = vac(stat);
  return { minutes, mean, factors: { def, pace, home, b2b, rates, vacancy } };
}

export function isBackToBack(season: PlayerGame[], teamGames: TeamGame[] | undefined, date: number): boolean {
  // Team played the day before (whether or not he did).
  if (teamGames) return teamGames.some((g) => g.date === date - DAY);
  return season.some((g) => g.date === date - DAY);
}

export function actualOf(g: PlayerGame): Record<string, number> {
  const a: Record<string, number> = { min: g.s.min };
  for (const s of RATE_STATS) a[s] = g.s[s];
  for (const [combo, parts] of Object.entries(COMBOS)) a[combo] = parts.reduce((s, k) => s + a[k], 0);
  return a;
}
