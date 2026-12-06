/**
 * League-wide numbers the projection model needs, built once per run from this season's games
 * (point-in-time in the backtest, since the backtest hides future weeks from Datasets):
 *
 * - defense factors: for each defense and position, how much players actually beat or fell
 *   short of their OWN season averages against that defense, per stat, in real yards/catches —
 *   shrunk toward 1.0 for small samples. Replaces "fantasy points allowed" as the read on how a
 *   defense plays a position.
 * - position averages a player's baseline can be pulled toward (regular contributors only).
 * - the "typical game" ratio: a position's median game as a share of the average game. Big games
 *   drag an average up, so the typical game sits below it.
 * - TD and red-zone rates for the anytime-TD chance.
 */
import { Datasets } from '../lib/datasets';
import { GameLine } from './history';
import { Pos, POSITIONS, isRegular, recentAvg, rowToGameLine } from './model';

/** Stats that get a defense factor, by position. TDs and INTs are too rare per game to read a
 * defense from reliably. */
export const DEFENSE_FACTOR_STATS: Record<Pos, (keyof GameLine['statline'])[]> = {
  WR: ['receptions', 'recYards', 'targets'],
  TE: ['receptions', 'recYards', 'targets'],
  RB: ['carries', 'rushYards', 'recYards'],
  QB: ['attempts', 'passYards'],
};
const TYPICAL_STATS: string[] = [
  'receptions', 'recYards', 'carries', 'rushYards', 'attempts', 'passYards',
  'completions', 'longestRec', 'longestRush', 'longestPass', 'rushRecYards', 'passRushYards',
];
/** A typical-game stat's value in one game (combined stats are sums). */
function statValue(g: GameLine, stat: string): number {
  if (stat === 'rushRecYards') return g.statline.rushYards + g.statline.recYards;
  if (stat === 'passRushYards') return g.statline.passYards + g.statline.rushYards;
  return (g.statline as Record<string, number | undefined>)[stat] ?? 0;
}

/** Pseudo player-games of "exactly average" added to every defense's sample. */
const DEFENSE_SHRINK_GAMES = 6;
/** Pseudo-games of the position's typical-game ratio added to a player's own. */
export const TYPICAL_SHRINK_GAMES = 8;

export interface DefenseFactor {
  factor: number;
  playerGames: number;
}

export interface ProjectionContext {
  season: number;
  regulars: Record<Pos, GameLine[][]>;
  defense: Record<Pos, Map<string, Partial<Record<string, DefenseFactor>>>>;
  typicalRatio: Record<Pos, Partial<Record<string, number>>>;
  tdRate: Record<Pos, number>;
  rzOppMean: Record<Pos, number>;
  rzConversion: Record<Pos, number>;
  /** League receiving yards per air yard (WR/TE regulars, this season). */
  yardsPerAirYard: number;
  peerMeanCache: Map<string, number>;
}

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

const tdOf = (pos: Pos) => (g: GameLine) => (pos === 'RB' ? g.statline.rushTd + g.statline.recTd : pos === 'QB' ? g.statline.passTd : g.statline.recTd);
const rzOppOf = (g: GameLine) => (g.statline.rzTargets ?? 0) + (g.statline.rzCarries ?? 0);

export async function buildProjectionContext(season: number): Promise<ProjectionContext> {
  const { rows } = await Datasets.playerStats();
  const logs = new Map<string, { pos: Pos; games: GameLine[] }>();
  for (const row of rows) {
    if (Number(row.season) !== season || row.season_type !== 'REG') continue;
    const pos = row.position as Pos;
    if (!POSITIONS.includes(pos)) continue;
    const e = logs.get(row.player_id) ?? { pos, games: [] };
    e.games.push(rowToGameLine(row));
    logs.set(row.player_id, e);
  }

  const regulars: Record<Pos, GameLine[][]> = { WR: [], RB: [], QB: [], TE: [] };
  for (const { pos, games } of logs.values()) if (isRegular(pos, games)) regulars[pos].push(games);

  const defense: ProjectionContext['defense'] = { WR: new Map(), RB: new Map(), QB: new Map(), TE: new Map() };
  const typicalRatio: ProjectionContext['typicalRatio'] = { WR: {}, RB: {}, QB: {}, TE: {} };
  const tdRate = { WR: 0, RB: 0, QB: 0, TE: 0 };
  const rzOppMean = { WR: 0, RB: 0, QB: 0, TE: 0 };
  const rzConversion = { WR: 0, RB: 0, QB: 0, TE: 0 };

  for (const pos of POSITIONS) {
    const players = regulars[pos];

    // Defense factors: each regular's game vs his own average in his OTHER games this season.
    const acc = new Map<string, Record<string, { actual: number; expected: number; n: number }>>();
    for (const games of players) {
      for (const stat of DEFENSE_FACTOR_STATS[pos]) {
        const total = games.reduce((s, g) => s + (g.statline[stat] ?? 0), 0);
        for (const g of games) {
          const expected = (total - (g.statline[stat] ?? 0)) / (games.length - 1);
          const byStat = acc.get(g.opponent) ?? {};
          const cell = byStat[stat] ?? { actual: 0, expected: 0, n: 0 };
          cell.actual += g.statline[stat] ?? 0;
          cell.expected += expected;
          cell.n += 1;
          byStat[stat] = cell;
          acc.set(g.opponent, byStat);
        }
      }
    }
    for (const [team, byStat] of acc) {
      const out: Partial<Record<string, DefenseFactor>> = {};
      for (const [stat, c] of Object.entries(byStat)) {
        if (c.n === 0 || c.expected <= 0) continue;
        const perGame = c.expected / c.n;
        const prior = DEFENSE_SHRINK_GAMES * perGame;
        out[stat] = { factor: (c.actual + prior) / (c.expected + prior), playerGames: c.n };
      }
      defense[pos].set(team, out);
    }

    // Typical game as a share of the average game, across every regular's games.
    for (const stat of TYPICAL_STATS) {
      const ratios: number[] = [];
      for (const games of players) {
        const avg = games.reduce((s, g) => s + statValue(g, stat), 0) / games.length;
        if (avg <= 0) continue;
        for (const g of games) ratios.push(statValue(g, stat) / avg);
      }
      if (ratios.length >= 30) typicalRatio[pos][stat] = median(ratios);
    }

    const allGames = players.flat();
    if (allGames.length > 0) {
      const tds = allGames.reduce((s, g) => s + tdOf(pos)(g), 0);
      const opps = allGames.reduce((s, g) => s + rzOppOf(g), 0);
      tdRate[pos] = tds / allGames.length;
      rzOppMean[pos] = opps / allGames.length;
      rzConversion[pos] = opps > 0 ? tds / opps : 0;
    }
  }

  let recYds = 0;
  let airYds = 0;
  for (const pos of ['WR', 'TE'] as Pos[]) {
    for (const games of regulars[pos]) for (const g of games) {
      recYds += g.statline.recYards;
      airYds += g.statline.airYards ?? 0;
    }
  }
  const yardsPerAirYard = airYds > 0 ? recYds / airYds : 0;
  return { season, regulars, defense, typicalRatio, tdRate, rzOppMean, rzConversion, yardsPerAirYard, peerMeanCache: new Map() };
}

/** Average of `baselineOf` across the position's regulars (memoized per key). */
export function peerMean(ctx: ProjectionContext, pos: Pos, key: string, baselineOf: (games: GameLine[]) => number): number {
  const k = `${pos}|${key}`;
  const hit = ctx.peerMeanCache.get(k);
  if (hit != null) return hit;
  const players = ctx.regulars[pos];
  const v = players.length > 0 ? players.reduce((s, g) => s + baselineOf(g), 0) / players.length : 0;
  ctx.peerMeanCache.set(k, v);
  return v;
}

export { recentAvg };
