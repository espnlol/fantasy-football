/**
 * Precomputes every tracked player's matchup against EVERY NFL team (not just their real next
 * opponent) — the dataset behind the "pick a team, see how everyone projects against them" view,
 * published separately as a Claude Artifact (same pattern as the NHL and NBA versions). Writes
 * one compact JSON file per team to public/grid-data/.
 *
 * analyzeWr/Rb/Qb/Te already take `opponent` as a plain parameter with no schedule coupling, so
 * no refactor was needed there (unlike NHL, which needed its "any opponent" core extracted).
 * What DID need fixing: several team-level helpers (recentAllowed, coverageStatsForTeam,
 * passRushProductionForTeam, teamDropbacksByWeek, getTopSnapPlayers) rebuilt their result from
 * scratch on every call instead of caching by (team, season) the way allowedSplitForTeam and
 * oLineTierForTeam already did — harmless at ~930 calls (one per player), but this script calls
 * them roughly 31x more (every player x every other team), so that gap is fixed at the source.
 */
import fs from 'node:fs';
import path from 'node:path';
import { Datasets, currentSeason, currentWeek } from './lib/datasets';
import { listRosterPlayers, PlayerCandidate } from './lib/players';
import { normalizeTeam } from './lib/teams';
import { analyzeWr, WrMatchupReport } from './matchup/wr';
import { analyzeRb, RbMatchupReport } from './matchup/rb';
import { analyzeQb, QbMatchupReport } from './matchup/qb';
import { analyzeTe, TeMatchupReport } from './matchup/te';
import { getInjuryStatus, applyInjuryToResult, InjuryStatus } from './matchup/injury';
import { getUsageTrend, usageTrendComponent, UsageTrend, USAGE_TREND_LABEL } from './matchup/usageTrend';
import { addComponent, CompositeResult } from './matchup/util';

const OUT_DIR = path.join(__dirname, '..', 'public', 'grid-data');
const TRACKED_POSITIONS = ['WR', 'RB', 'QB', 'TE'];

type FullReport = WrMatchupReport | RbMatchupReport | QbMatchupReport | TeMatchupReport;
type SlimPlayer = Pick<PlayerCandidate, 'gsisId' | 'name' | 'position' | 'team'>;
type GridCell = {
  position: 'WR' | 'RB' | 'QB' | 'TE';
  player: SlimPlayer;
  injuryStatus: Pick<InjuryStatus, 'status' | 'primaryInjury'> | null;
  recommendation: CompositeResult;
} & Omit<FullReport, 'ownHistoryVsOpponent' | 'recommendation' | 'defensiveCoordinator'> & {
    ownHistoryVsOpponent: FullReport['ownHistoryVsOpponent']['summary'];
  };

/** Fields named opponent*AllowedTo* all share this shape; the grid keeps the current season's
 * rate (what the matchup is actually about) and the last-4-games trend, dropping the prior
 * season's full split — useful depth for the one real matchup a player gets in the regular app,
 * excess weight across 31 hypothetical opponents at once. */
const ALLOWED_SPLIT_KEYS = ['opponentPassDefenseAllowedToWr', 'opponentRunDefenseAllowedToRb', 'opponentPassDefenseAllowedToQb', 'opponentPassDefenseAllowedToTe'];

async function analyzeFor(player: PlayerCandidate, opponent: string, season: number, week: number): Promise<FullReport> {
  if (player.position === 'WR') return analyzeWr(player.gsisId, player.name, player.team, opponent, season, week);
  if (player.position === 'RB') return analyzeRb(player.gsisId, player.name, player.team, opponent, season, week);
  if (player.position === 'QB') return analyzeQb(player.gsisId, player.name, player.team, opponent, season, week);
  return analyzeTe(player.gsisId, player.name, player.team, opponent, season, week);
}

/**
 * Several fields blow up the grid's size for no benefit to it, all stay full-size in the regular
 * single-opponent app output since this trim is specific to the cross-team file size budget:
 *  - each pass rusher's full vsTierBreakdown (rushersVsMyTier already gives the one tier that matters)
 *  - rushersVsMyTier as a SEPARATE array (it's topRushers.map(...) in the source — same order, same
 *    players — so its vsThisTier is merged onto each topRusher entry instead of repeating name+rate)
 *  - the embedded starting-QB game log (the grid only needs the summary rate)
 *  - "team" on opposing-personnel entries (topRushers, opponentCornerbacks, opponentCoverageDefenders)
 *    — always equal to this file's own team, since the grid is organized one file per opponent
 *  - the full list of backup QB names behind myOline's pressure-rate proxy (just the count matters)
 *  - the "Usage trend" component: it's computed from the player alone, not the matchup, so it's
 *    identical across all 31 of a player's opponent cells; its effect is already folded into
 *    score/lean, only the duplicated explanatory row is dropped here
 *  - practiceStatus and asOfWeek on injuryStatus: also opponent-independent (and asOfWeek is
 *    just the generation week, already in index.json) — status + primaryInjury carry the signal
 *  - personnel lists capped tighter for the grid (top 3 pass rushers, top 2 coverage defenders
 *    instead of 4/3) — both arrays are already sorted by volume, so this keeps the names that
 *    matter most and drops the long tail
 */
function trim(position: 'WR' | 'RB' | 'QB' | 'TE', player: PlayerCandidate, report: FullReport, injuryStatus: InjuryStatus | null, recommendation: CompositeResult): GridCell {
  const { ownHistoryVsOpponent, recommendation: _drop, defensiveCoordinator: _dc, ...rest } = report as FullReport & {
    recommendation: CompositeResult;
    qb?: { name: string; vsThisDefense: unknown; games: unknown[] } | null;
    opponentPassRush?: { topRushers: Record<string, unknown>[]; rushersVsMyTier: { vsThisTier: unknown }[] };
    opponentCornerbacks?: Record<string, unknown>[];
    opponentCoverageDefenders?: Record<string, unknown>[];
    myOline?: { thisSeason: { qbNames: string[]; [k: string]: unknown }; lastSeason: unknown };
  };

  if (rest.qb) {
    const { games: _qbGames, ...qbRest } = rest.qb;
    rest.qb = qbRest as typeof rest.qb;
  }
  if (rest.opponentPassRush) {
    const { rushersVsMyTier, ...passRushRest } = rest.opponentPassRush;
    rest.opponentPassRush = {
      ...passRushRest,
      topRushers: rest.opponentPassRush.topRushers
        .map(({ vsTierBreakdown, team: _team, ...r }, i) => ({ ...r, vsThisTier: rushersVsMyTier[i]?.vsThisTier }))
        .slice(0, 3),
    } as unknown as typeof rest.opponentPassRush;
  }
  if (rest.opponentCornerbacks) {
    rest.opponentCornerbacks = rest.opponentCornerbacks.map(({ team: _team, ...r }) => r).slice(0, 2);
  }
  if (rest.opponentCoverageDefenders) {
    rest.opponentCoverageDefenders = rest.opponentCoverageDefenders.map(({ team: _team, ...r }) => r).slice(0, 2);
  }
  if (rest.myOline) {
    const { qbNames, ...thisSeasonRest } = rest.myOline.thisSeason;
    rest.myOline = { thisSeason: { ...thisSeasonRest, qbCount: qbNames.length } } as unknown as typeof rest.myOline;
  }
  for (const key of ALLOWED_SPLIT_KEYS) {
    const split = (rest as Record<string, unknown>)[key] as { thisSeason: unknown; lastSeason: unknown; recentForm: unknown } | undefined;
    if (split) (rest as Record<string, unknown>)[key] = { thisSeason: split.thisSeason, recentForm: split.recentForm };
  }

  const slimPlayer: SlimPlayer = { gsisId: player.gsisId, name: player.name, position: player.position, team: player.team };
  const slimRecommendation: CompositeResult = {
    ...recommendation,
    components: recommendation.components.filter((c) => c.label !== USAGE_TREND_LABEL),
  };

  return {
    position,
    player: slimPlayer,
    injuryStatus: injuryStatus ? { status: injuryStatus.status, primaryInjury: injuryStatus.primaryInjury } : null,
    recommendation: slimRecommendation,
    ...rest,
    ownHistoryVsOpponent: ownHistoryVsOpponent.summary,
  } as GridCell;
}

async function main(): Promise<void> {
  const season = currentSeason();
  const { rows: games } = await Datasets.games();
  const week = currentWeek(games, season);
  console.log(`Generating cross-team grid data for the ${season} season (as of week ${week})...`);

  fs.mkdirSync(OUT_DIR, { recursive: true });

  const players = await listRosterPlayers(season, TRACKED_POSITIONS);
  const teams = [...new Set(players.map((p) => normalizeTeam(p.team)))].sort();
  console.log(`${players.length} players, ${teams.length} teams.`);

  const byTeam = new Map<string, GridCell[]>(teams.map((t) => [t, []]));

  let failed = 0;
  for (const [i, player] of players.entries()) {
    process.stdout.write(`\r[${i + 1}/${players.length}] ${player.name.padEnd(28)}`);
    try {
      const [injury, usageTrend] = await Promise.all([
        getInjuryStatus(player.gsisId, player.team, season, week),
        player.position === 'QB' ? Promise.resolve(null as UsageTrend | null) : getUsageTrend(player.gsisId, player.team, season),
      ]);

      const opponents = teams.filter((t) => t !== normalizeTeam(player.team));
      for (const opponent of opponents) {
        const report = await analyzeFor(player, opponent, season, week);
        let recommendation = applyInjuryToResult(report.recommendation, injury);
        if (usageTrend) recommendation = addComponent(recommendation, usageTrendComponent(usageTrend));
        byTeam.get(opponent)!.push(trim(player.position as 'WR' | 'RB' | 'QB' | 'TE', player, report, injury, recommendation));
      }
    } catch (err) {
      failed++;
      console.error(`\nFailed for ${player.name} (${player.gsisId}): ${(err as Error).message}`);
    }
  }
  process.stdout.write('\n');

  let totalBytes = 0;
  for (const [team, cells] of byTeam) {
    const json = JSON.stringify(cells);
    totalBytes += json.length;
    fs.writeFileSync(path.join(OUT_DIR, `${team}.json`), json);
  }

  const index = {
    season,
    week,
    generatedAt: new Date().toISOString(),
    teams,
    playerCount: players.length,
    failed,
  };
  fs.writeFileSync(path.join(OUT_DIR, 'index.json'), JSON.stringify(index));

  console.log(`Done: ${players.length - failed}/${players.length} players. Wrote ${teams.length} team files (${(totalBytes / 1024 / 1024).toFixed(1)} MB total) to ${OUT_DIR}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
