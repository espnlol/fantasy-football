/**
 * When a teammate is ruled out, shift some of his workload to the players left — sized from what
 * actually happened this season when a regular missed a game (measured in the December study):
 *
 * - RB: the backs left picked up ~30% of a missing regular's carries (the rest went to newly
 *   signed or elevated players, or the team ran less); the top remaining back took ~70% of that.
 *   Re-projecting with that split cut backups' carry misses ~7% in those games.
 * - QB: the next QB took ~40% of the missing starter's attempts on top of his own (9 games — a
 *   small sample, but every redistribution tried beat none).
 * - WR/TE: a missing receiver's targets spread across the whole offense; every redistribution
 *   tried made teammates' projections WORSE than no change, so receivers get no bump.
 *
 * Out counts fully, Doubtful at 75% (most Doubtful players sit). Applies only to the team's next
 * game — that's the week the injury report is for.
 *
 * The QB rule was measured on FRESH absences (the starter played in one of the two previous weeks).
 * When the starter has already been out longer, the QB who took over has started since — adding
 * 40% of the starter's attempts on top made those projections worse (attempts miss 11.4 -> 16.1,
 * 23 games), while projecting him from only the games since the starter went down was best (11.2;
 * passing yards 82 -> 58 vs the boost). So a stale absence gets that instead (`roleSinceWeek`).
 * RBs keep the boost either way — for backs it was as good as the alternatives in both cases.
 */
import { GameLine } from './history';
import { recentAvg } from './model';

export const VACANCY = {
  rbShareToTeammates: 0.3,
  rbTopBackupShare: 0.7,
  qbShareToBackup: 0.4,
  doubtfulWeight: 0.75,
};

export interface VolumeBoost {
  carries?: number;
  attempts?: number;
  /** Project from only this player's games from this week on (a QB who has already taken over). */
  roleSinceWeek?: number;
  /** Plain-language reason shown on the card. */
  note: string;
}

export interface TeammateLite {
  gsisId: string;
  name: string;
  position: string;
  depthRank: number | null;
  status: string | null;
  games: GameLine[];
}

const outWeight = (status: string | null) => (status === 'Out' ? 1 : status === 'Doubtful' ? VACANCY.doubtfulWeight : 0);
const last4 = (games: GameLine[]) => [...games].sort((a, b) => a.week - b.week).slice(-4);
const lastWeekOf = (games: GameLine[]) => Math.max(0, ...games.map((g) => g.week));
/** Played in one of the two weeks before `targetWeek` — the backtests' "fresh absence" definition. */
const playedRecently = (t: TeammateLite, targetWeek: number) => lastWeekOf(t.games) >= targetWeek - 2;

/** Boosts for one team's players for its game in `targetWeek`, keyed by gsisId. */
export function teamVacancyBoosts(teammates: TeammateLite[], targetWeek: number): Map<string, VolumeBoost> {
  const boosts = new Map<string, VolumeBoost>();

  // Running backs: carries.
  const rbs = teammates.filter((t) => t.position === 'RB');
  const outRbs = rbs.filter((t) => outWeight(t.status) > 0);
  const vacatedCarries = outRbs.reduce((s, t) => s + outWeight(t.status) * recentAvg(last4(t.games), (g) => g.statline.carries, Infinity), 0);
  if (vacatedCarries >= 3) {
    const left = rbs.filter((t) => outWeight(t.status) === 0).map((t) => ({ t, carries: recentAvg(last4(t.games), (g) => g.statline.carries, Infinity) }));
    left.sort((a, b) => b.carries - a.carries);
    const pool = vacatedCarries * VACANCY.rbShareToTeammates;
    const rest = left.slice(1).reduce((s, x) => s + x.carries, 0);
    const who = outRbs.map((t) => `${t.name} (${t.status})`).join(', ');
    left.forEach((x, i) => {
      const extra = i === 0 ? pool * (left.length > 1 ? VACANCY.rbTopBackupShare : 1) : rest > 0 ? pool * (1 - VACANCY.rbTopBackupShare) * (x.carries / rest) : 0;
      if (extra >= 0.5) {
        boosts.set(x.t.gsisId, {
          carries: Math.round(extra * 10) / 10,
          note: `${who} — projected +${Math.round(extra * 10) / 10} carries. This season, the backs left picked up about 30% of a missing regular's carries${i === 0 ? ', most of it to the top backup' : ''}.`,
        });
      }
    });
  }

  // Quarterbacks: attempts to the next QB up (depth chart first, then recent volume).
  const qbs = teammates.filter((t) => t.position === 'QB');
  const outQbs = qbs.filter((t) => outWeight(t.status) > 0);
  const freshOut = outQbs.filter((t) => playedRecently(t, targetWeek));
  const staleOut = outQbs.filter((t) => !playedRecently(t, targetWeek) && recentAvg(last4(t.games), (g) => g.statline.attempts, Infinity) >= 15);
  const next = qbs
    .filter((t) => outWeight(t.status) === 0)
    .sort((a, b) => (a.depthRank ?? 99) - (b.depthRank ?? 99) || recentAvg(b.games, (g) => g.statline.attempts) - recentAvg(a.games, (g) => g.statline.attempts))[0];
  const vacatedAttempts = freshOut.reduce((s, t) => s + outWeight(t.status) * recentAvg(last4(t.games), (g) => g.statline.attempts, Infinity), 0);
  if (next && vacatedAttempts >= 10) {
    const extra = Math.round(vacatedAttempts * VACANCY.qbShareToBackup * 10) / 10;
    boosts.set(next.gsisId, {
      attempts: extra,
      note: `${freshOut.map((t) => `${t.name} (${t.status})`).join(', ')} — projected +${extra} pass attempts. In this season's games with the starter out, the next QB up added about 40% of the starter's attempts to his own.`,
    });
  } else if (next && staleOut.length) {
    const since = Math.max(...staleOut.map((t) => lastWeekOf(t.games))) + 1;
    const starts = next.games.filter((g) => g.week >= since && g.statline.attempts >= 10);
    if (starts.length) {
      const who = staleOut.map((t) => `${t.name} (${t.status}, last played week ${since - 1})`).join(', ');
      boosts.set(next.gsisId, {
        roleSinceWeek: since,
        note: `${who} — projected from his ${starts.length} game${starts.length === 1 ? '' : 's'} since taking over, not his backup snaps. For a QB who has already stepped in, that beat adding the starter's workload on played games.`,
      });
    }
  }
  return boosts;
}

export interface QbOut {
  /** 0-1: Out 1, Doubtful 0.75. */
  weight: number;
  name: string;
  status: string;
}

/** The team's starting QB, if he's Out or Doubtful: the QB who played in one of the two weeks
 * before `targetWeek` with the most pass attempts over his last 4 (15+ a game) — the same
 * definition the backtest measured the receiver effect with. */
export function startingQbOut(teammates: TeammateLite[], targetWeek: number): QbOut | null {
  let starter: { t: TeammateLite; att: number } | null = null;
  for (const t of teammates) {
    if (t.position !== 'QB' || t.games.length === 0) continue;
    if (!playedRecently(t, targetWeek)) continue;
    const att = recentAvg(last4(t.games), (g) => g.statline.attempts, Infinity);
    if (att >= 15 && (!starter || att > starter.att)) starter = { t, att };
  }
  if (!starter) return null;
  const weight = outWeight(starter.t.status);
  return weight > 0 ? { weight, name: starter.t.name, status: starter.t.status! } : null;
}

/** Per-play efficiency used to turn extra volume into extra yards/TDs, pulled toward league
 * norms so a backup's handful of carries or throws can't produce a wild rate. */
export function efficiency(games: GameLine[]) {
  const sum = (f: (g: GameLine) => number) => games.reduce((s, g) => s + f(g), 0);
  const carries = sum((g) => g.statline.carries);
  const attempts = sum((g) => g.statline.attempts);
  return {
    ypc: (sum((g) => g.statline.rushYards) + 4.2 * 30) / (carries + 30),
    rushTdPerCarry: (sum((g) => g.statline.rushTd) + 0.03 * 30) / (carries + 30),
    compPct: (sum((g) => g.statline.completions ?? 0) + 0.64 * 100) / (attempts + 100),
    ypa: (sum((g) => g.statline.passYards) + 6.9 * 100) / (attempts + 100),
    passTdPerAtt: (sum((g) => g.statline.passTd) + 0.045 * 100) / (attempts + 100),
    intPerAtt: (sum((g) => g.statline.interceptions) + 0.022 * 100) / (attempts + 100),
  };
}

/** Extra amount of a projected stat that a volume boost implies (0 when it doesn't touch it). */
export function boostDelta(stat: string, boost: VolumeBoost | undefined, games: GameLine[]): number {
  if (!boost) return 0;
  const e = efficiency(games);
  const c = boost.carries ?? 0;
  const a = boost.attempts ?? 0;
  switch (stat) {
    case 'carries':
      return c;
    case 'rushYards':
    case 'rushRecYards':
      return c * e.ypc;
    case 'totalTd':
      return c * e.rushTdPerCarry;
    case 'attempts':
      return a;
    case 'completions':
      return a * e.compPct;
    case 'passYards':
    case 'passRushYards':
      return a * e.ypa;
    case 'passTd':
      return a * e.passTdPerAtt;
    case 'interceptions':
      return a * e.intPerAtt;
    default:
      return 0;
  }
}
