import { Datasets } from '../lib/datasets';
import { num } from '../lib/csv';
import { normalizeTeam } from '../lib/teams';
import { GameLine } from './history';
import { StatProjection, projectStat } from './util';
import { coefficientOfVariation, spreadFromCv } from './volatility';
import { GameWeather, passingEfficiencyMultiplier } from '../lib/weather';

/** Every one of a player's own regular-season games this season, any opponent — the baseline a
 * real-stat prediction scales (as opposed to playerVsOpponentHistory, which is filtered to one
 * specific opponent). */
export async function seasonGameLog(gsisId: string, season: number): Promise<GameLine[]> {
  const { rows } = await Datasets.playerStats();
  const games: GameLine[] = [];
  for (const row of rows) {
    if (row.player_id !== gsisId) continue;
    if (Number(row.season) !== season || row.season_type !== 'REG') continue;
    games.push({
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
      },
      pprPoints: num(row, 'fantasy_points_ppr') ?? 0,
    });
  }
  games.sort((a, b) => a.week - b.week);
  return games;
}

/** Games ago gets half as much weight every HALF_LIFE games — the most recent game counts ~2x a
 * player's own average from 4 games back. A flat season average treats week 1 and last week
 * identically, which understates a real role change (benched early, a starter now); this tracks
 * current form instead, while still using the whole season as a sample. */
const HALF_LIFE_GAMES = 4;

function recentAvg(games: GameLine[], pick: (g: GameLine) => number): number {
  if (games.length === 0) return 0;
  const ordered = [...games].sort((a, b) => a.week - b.week);
  const n = ordered.length;
  let weightedSum = 0;
  let totalWeight = 0;
  ordered.forEach((g, i) => {
    const gamesAgo = n - 1 - i;
    const weight = Math.pow(0.5, gamesAgo / HALF_LIFE_GAMES);
    weightedSum += pick(g) * weight;
    totalWeight += weight;
  });
  return Math.round((weightedSum / totalWeight) * 10) / 10;
}

/** This exact stat's own game-to-game spread (not the position's single caliber metric) — a
 * player can have a steady target share but spiky yards, so each projected stat gets its own
 * boom/bust-calibrated range instead of one width applied everywhere. */
function spread(games: GameLine[], pick: (g: GameLine) => number): number {
  return spreadFromCv(coefficientOfVariation(games.map(pick)));
}

/** The one real-stat metric this project uses as a position's "caliber" ranking — receiving
 * yards for WR/TE, scrimmage yards for RB, passing yards for QB. Not a fantasy-points metric:
 * picked to answer "how good is this player at the thing their position does," not "how many
 * PPR points do they score." */
export function caliberMetric(position: 'WR' | 'RB' | 'QB' | 'TE', games: GameLine[]): number {
  if (position === 'WR' || position === 'TE') return recentAvg(games, (g) => g.statline.recYards);
  if (position === 'RB') return recentAvg(games, (g) => g.statline.rushYards + g.statline.recYards);
  return recentAvg(games, (g) => g.statline.passYards);
}

/** Per-game real-stat projections for the position's headline counting stats, scaled by the same
 * composite percentile the matchup score already uses — see percentileToMultiplier. This is the
 * "how many yards/catches/TDs will they get" prediction the player-centric view shows instead of
 * fantasy points. `weather`, when given, applies a passing-efficiency penalty (lib/weather.ts) to
 * the passing/receiving yardage baselines for an outdoor game with real wind/cold. */
export function projectRealStats(
  position: 'WR' | 'RB' | 'QB' | 'TE',
  games: GameLine[],
  compositePct: number,
  weather?: GameWeather | null,
): StatProjection[] {
  const windChillMult = passingEfficiencyMultiplier(weather ?? null);

  if (position === 'WR' || position === 'TE') {
    return [
      projectStat(
        'receptions',
        'Receptions',
        recentAvg(games, (g) => g.statline.receptions),
        compositePct,
        spread(games, (g) => g.statline.receptions),
      ),
      projectStat(
        'recYards',
        'Receiving yards',
        recentAvg(games, (g) => g.statline.recYards),
        compositePct,
        spread(games, (g) => g.statline.recYards),
        recentAvg(games, (g) => g.statline.recYards) * windChillMult,
      ),
      projectStat(
        'recTd',
        'Receiving TDs',
        recentAvg(games, (g) => g.statline.recTd),
        compositePct,
        spread(games, (g) => g.statline.recTd),
      ),
    ];
  }
  if (position === 'RB') {
    return [
      projectStat(
        'carries',
        'Carries',
        recentAvg(games, (g) => g.statline.carries),
        compositePct,
        spread(games, (g) => g.statline.carries),
      ),
      projectStat(
        'rushYards',
        'Rushing yards',
        recentAvg(games, (g) => g.statline.rushYards),
        compositePct,
        spread(games, (g) => g.statline.rushYards),
      ),
      projectStat(
        'recYards',
        'Receiving yards',
        recentAvg(games, (g) => g.statline.recYards),
        compositePct,
        spread(games, (g) => g.statline.recYards),
        recentAvg(games, (g) => g.statline.recYards) * windChillMult,
      ),
      projectStat(
        'totalTd',
        'Total TDs',
        recentAvg(games, (g) => g.statline.rushTd + g.statline.recTd),
        compositePct,
        spread(games, (g) => g.statline.rushTd + g.statline.recTd),
      ),
    ];
  }
  return [
    projectStat(
      'attempts',
      'Pass attempts',
      recentAvg(games, (g) => g.statline.attempts),
      compositePct,
      spread(games, (g) => g.statline.attempts),
    ),
    projectStat(
      'passYards',
      'Passing yards',
      recentAvg(games, (g) => g.statline.passYards),
      compositePct,
      spread(games, (g) => g.statline.passYards),
      recentAvg(games, (g) => g.statline.passYards) * windChillMult,
    ),
    projectStat(
      'passTd',
      'Passing TDs',
      recentAvg(games, (g) => g.statline.passTd),
      compositePct,
      spread(games, (g) => g.statline.passTd),
    ),
    // Interceptions run the other way: a favorable matchup (high compositePct) should project
    // FEWER picks, not more, so this feeds the inverted percentile into the same formula.
    {
      ...projectStat(
        'interceptions',
        'Interceptions',
        recentAvg(games, (g) => g.statline.interceptions),
        100 - compositePct,
        spread(games, (g) => g.statline.interceptions),
      ),
      inverted: true,
    },
  ];
}
