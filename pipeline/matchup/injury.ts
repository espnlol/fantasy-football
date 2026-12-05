import { Datasets } from '../lib/datasets';
import { normalizeTeam } from '../lib/teams';
import { addComponent, CompositeResult, ScoreComponent } from './util';

export interface InjuryStatus {
  /** 'Out' | 'Doubtful' | 'Questionable' | 'Healthy' — 'Healthy' covers both "never on a report" and "was on
   * the report but cleared with no game designation." */
  status: string;
  primaryInjury: string | null;
  practiceStatus: string | null;
  asOfWeek: number;
}

/** Oldest team report still treated as current — covers a bye week (teams on bye file no report)
 * or a Thursday game (the next week's report doesn't start until Wednesday). */
const MAX_REPORT_AGE_WEEKS = 2;

/** The official weekly report, not a Twitter/beat-reporter feed — see Methodology for why.
 * `force` bypasses the injuries dataset's cache (2hr TTL) for an on-demand refresh — see
 * update-injuries.ts, which re-checks this without redoing the rest of the pipeline.
 *
 * Reads only the player's TEAM's most recent report (at or before `week`): a player who was
 * listed weeks ago and has since dropped off the report has recovered, so an old "Out (week 9)"
 * row must not keep showing as his current status. Not on that latest report = no designation. */
export async function getInjuryStatus(
  gsisId: string,
  team: string,
  season: number,
  week: number,
  force = false,
): Promise<InjuryStatus | null> {
  const { rows } = await Datasets.injuries(season, force);
  const myTeam = normalizeTeam(team);
  let reportWeek = 0;
  for (const r of rows) {
    const wk = Number(r.week);
    if (wk <= week && wk > reportWeek && normalizeTeam(r.team) === myTeam) reportWeek = wk;
  }
  if (reportWeek === 0 || reportWeek < week - MAX_REPORT_AGE_WEEKS) return null;
  const latest = rows.find((r) => r.gsis_id === gsisId && Number(r.week) === reportWeek);
  if (!latest) return null;
  return {
    status: latest.report_status || 'Healthy',
    primaryInjury: latest.report_primary_injury || latest.practice_primary_injury || null,
    practiceStatus: latest.practice_status || null,
    asOfWeek: Number(latest.week),
  };
}

/**
 * Out/Doubtful hard-cap the lean to Avoid regardless of how good the matchup looks — recommending a "Start" for
 * someone who's very unlikely to play would be actively misleading. The underlying matchup score is left
 * visible (weight 0 on that component) so "how good would this matchup be if healthy" isn't lost. Questionable
 * is a soft penalty instead: most Questionable tags do end up playing.
 */
export function applyInjuryToResult(result: CompositeResult, injury: InjuryStatus | null): CompositeResult {
  if (!injury || injury.status === 'Healthy') return result;

  const injuryNote = injury.primaryInjury ? ` — ${injury.primaryInjury}` : '';

  if (injury.status === 'Out' || injury.status === 'Doubtful') {
    const component: ScoreComponent = {
      label: `Injury status: ${injury.status}`,
      percentile: 0,
      weight: 0,
      detail: `Listed as ${injury.status}${injuryNote} (week ${injury.asOfWeek} report). Overrides the matchup-based lean below regardless of score — very unlikely to play a full workload.`,
    };
    return { ...result, lean: 'Avoid', components: [component, ...result.components] };
  }

  // Questionable
  const component: ScoreComponent = {
    label: 'Injury status: Questionable',
    percentile: 35,
    weight: 2,
    detail: `Listed as Questionable${injuryNote} (week ${injury.asOfWeek} report). Most Questionable tags do end up playing — recheck closer to kickoff.`,
  };
  return addComponent(result, component, true);
}
