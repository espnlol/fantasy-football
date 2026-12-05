/**
 * Red-zone usage: a player's share of his own team's red-zone looks (targets + carries on plays
 * snapped inside the opponent's 20), over the games he actually played — the opportunities most
 * TDs come from. Counted from play-by-play (lib/datasets.ts rz_targets / rz_carries).
 */
import { Datasets } from '../lib/datasets';
import { num } from '../lib/csv';
import { normalizeTeam } from '../lib/teams';
import { GameLine } from './history';

export interface TeamRedZoneTotals {
  /** `${team}|${week}` -> that team's red-zone targets and carries that game. */
  byTeamWeek: Map<string, { targets: number; carries: number }>;
}

export async function buildTeamRedZoneTotals(season: number): Promise<TeamRedZoneTotals> {
  const { rows } = await Datasets.playerStats();
  const byTeamWeek = new Map<string, { targets: number; carries: number }>();
  for (const row of rows) {
    if (Number(row.season) !== season || row.season_type !== 'REG') continue;
    const key = `${normalizeTeam(row.recent_team)}|${row.week}`;
    const t = byTeamWeek.get(key) ?? { targets: 0, carries: 0 };
    t.targets += num(row, 'rz_targets') ?? 0;
    t.carries += num(row, 'rz_carries') ?? 0;
    byTeamWeek.set(key, t);
  }
  return { byTeamWeek };
}

export interface RedZoneWindow {
  games: number;
  targets: number;
  carries: number;
  /** Looks (targets + carries) per game. */
  looksPerGame: number;
  /** Shares of his team's red-zone looks in the games he played, 0-100 (null when the team had none). */
  share: number | null;
  targetShare: number | null;
  carryShare: number | null;
  /** Rushing + receiving TDs (QBs: rushing only) — all TDs, not only red-zone ones. */
  tds: number;
}

export interface RedZoneProfile {
  season: RedZoneWindow;
  last4: RedZoneWindow;
  /** 1 = highest season share among tracked players at his position. Filled by the caller. */
  positionRank?: number;
  positionCount?: number;
}

const pct = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 1000) / 10 : null);

function windowFor(games: GameLine[], totals: TeamRedZoneTotals, position: string): RedZoneWindow {
  let targets = 0;
  let carries = 0;
  let teamTargets = 0;
  let teamCarries = 0;
  let tds = 0;
  for (const g of games) {
    targets += g.statline.rzTargets ?? 0;
    carries += g.statline.rzCarries ?? 0;
    const team = totals.byTeamWeek.get(`${g.team}|${g.week}`);
    if (team) {
      teamTargets += team.targets;
      teamCarries += team.carries;
    }
    tds += position === 'QB' ? g.statline.rushTd : g.statline.rushTd + g.statline.recTd;
  }
  return {
    games: games.length,
    targets,
    carries,
    looksPerGame: games.length ? Math.round(((targets + carries) / games.length) * 10) / 10 : 0,
    share: pct(targets + carries, teamTargets + teamCarries),
    targetShare: pct(targets, teamTargets),
    carryShare: pct(carries, teamCarries),
    tds,
  };
}

export function redZoneProfile(games: GameLine[], totals: TeamRedZoneTotals, position: string): RedZoneProfile {
  const ordered = [...games].sort((a, b) => a.week - b.week);
  return { season: windowFor(ordered, totals, position), last4: windowFor(ordered.slice(-4), totals, position) };
}
