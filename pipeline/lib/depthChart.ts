import { Datasets } from './datasets';
import { normalizeTeam } from './teams';

export interface DepthSlot {
  posAbb: 'WR' | 'RB' | 'QB' | 'TE';
  rank: number;
}

const OFFENSE_POS = new Set(['WR', 'RB', 'QB', 'TE']);

/**
 * The real depth chart (who's actually WR1 vs WR3), not the generic position group the grid
 * uses elsewhere. depth_charts_{season}.csv is a rolling log of every intraday snapshot all
 * season (same shape the project's getStartersByPosAbb already handles for defense) — this
 * takes each team's own latest snapshot and keeps only the offensive skill positions.
 * A player who appears twice (e.g. logged under more than one personnel package) keeps their
 * best (lowest-number) rank.
 */
let cache = new Map<number, Promise<Map<string, Map<string, DepthSlot>>>>();

export function offenseDepthChart(season: number): Promise<Map<string, Map<string, DepthSlot>>> {
  let cached = cache.get(season);
  if (!cached) {
    cached = buildAll(season);
    cache.set(season, cached);
  }
  return cached;
}

async function buildAll(season: number): Promise<Map<string, Map<string, DepthSlot>>> {
  const { rows } = await Datasets.depthCharts(season);

  const latestDtByTeam = new Map<string, string>();
  for (const row of rows) {
    const team = normalizeTeam(row.team);
    const cur = latestDtByTeam.get(team);
    if (!cur || row.dt > cur) latestDtByTeam.set(team, row.dt);
  }

  const result = new Map<string, Map<string, DepthSlot>>();
  for (const row of rows) {
    const team = normalizeTeam(row.team);
    if (row.dt !== latestDtByTeam.get(team)) continue;
    if (!OFFENSE_POS.has(row.pos_abb)) continue;
    if (!row.gsis_id) continue;

    const rank = Number(row.pos_rank);
    if (!Number.isFinite(rank)) continue;

    const teamMap = result.get(team) ?? new Map<string, DepthSlot>();
    const existing = teamMap.get(row.gsis_id);
    if (!existing || rank < existing.rank) {
      teamMap.set(row.gsis_id, { posAbb: row.pos_abb as DepthSlot['posAbb'], rank });
    }
    result.set(team, teamMap);
  }
  return result;
}
