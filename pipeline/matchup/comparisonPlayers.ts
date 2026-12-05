import { Datasets } from '../lib/datasets';
import { num } from '../lib/csv';
import { normalizeTeam } from '../lib/teams';
import { GameLine } from './history';
import { caliberMetric } from './realStats';

export interface ComparisonPlayer {
  gsisId: string;
  name: string;
  team: string;
  caliberPerGame: number;
  games: number;
  statline: GameLine['statline'];
  pprPoints: number;
}

/**
 * Real players of similar caliber (by caliberMetric — receiving/scrimmage/passing yards per
 * game) who've actually played this exact opponent this season, with their real stat line from
 * those games — not a hypothetical, an answer to "how have players like him really done against
 * this team." Ranked by closeness to `myCaliberPerGame`, nearest first.
 */
export async function comparisonPlayersVsOpponent(
  position: 'WR' | 'RB' | 'QB' | 'TE',
  opponent: string,
  season: number,
  myGsisId: string,
  myCaliberPerGame: number,
  topN = 5,
): Promise<ComparisonPlayer[]> {
  const { rows } = await Datasets.playerStats();
  const opp = normalizeTeam(opponent);

  const bySeasonPlayer = new Map<string, GameLine[]>();
  const vsOppPlayer = new Map<string, GameLine[]>();
  const nameByPlayer = new Map<string, string>();
  const teamByPlayer = new Map<string, string>();

  for (const row of rows) {
    if (Number(row.season) !== season || row.season_type !== 'REG') continue;
    if (row.position !== position) continue;
    if (row.player_id === myGsisId) continue;

    const line: GameLine = {
      season,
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
    };

    const arr = bySeasonPlayer.get(row.player_id) ?? [];
    arr.push(line);
    bySeasonPlayer.set(row.player_id, arr);
    nameByPlayer.set(row.player_id, row.player_display_name);
    teamByPlayer.set(row.player_id, line.team);

    if (line.opponent === opp) {
      const vsArr = vsOppPlayer.get(row.player_id) ?? [];
      vsArr.push(line);
      vsOppPlayer.set(row.player_id, vsArr);
    }
  }

  const candidates: ComparisonPlayer[] = [];
  for (const [gsisId, vsOppGames] of vsOppPlayer) {
    const seasonGames = bySeasonPlayer.get(gsisId) ?? [];
    const caliber = caliberMetric(position, seasonGames);
    const totalGames = vsOppGames.length;
    const sumField = (pick: (g: GameLine) => number) => vsOppGames.reduce((s, g) => s + pick(g), 0) / totalGames;
    candidates.push({
      gsisId,
      name: nameByPlayer.get(gsisId) ?? gsisId,
      team: teamByPlayer.get(gsisId) ?? '',
      caliberPerGame: caliber,
      games: totalGames,
      statline: {
        targets: Math.round(sumField((g) => g.statline.targets) * 10) / 10,
        receptions: Math.round(sumField((g) => g.statline.receptions) * 10) / 10,
        recYards: Math.round(sumField((g) => g.statline.recYards) * 10) / 10,
        recTd: Math.round(sumField((g) => g.statline.recTd) * 10) / 10,
        carries: Math.round(sumField((g) => g.statline.carries) * 10) / 10,
        rushYards: Math.round(sumField((g) => g.statline.rushYards) * 10) / 10,
        rushTd: Math.round(sumField((g) => g.statline.rushTd) * 10) / 10,
        attempts: Math.round(sumField((g) => g.statline.attempts) * 10) / 10,
        passYards: Math.round(sumField((g) => g.statline.passYards) * 10) / 10,
        passTd: Math.round(sumField((g) => g.statline.passTd) * 10) / 10,
        interceptions: Math.round(sumField((g) => g.statline.interceptions) * 10) / 10,
      },
      pprPoints: Math.round(sumField((g) => g.pprPoints) * 10) / 10,
    });
  }

  candidates.sort((a, b) => Math.abs(a.caliberPerGame - myCaliberPerGame) - Math.abs(b.caliberPerGame - myCaliberPerGame));
  return candidates.slice(0, topN);
}
