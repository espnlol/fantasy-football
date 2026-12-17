/**
 * Precomputes every tracked NBA player's matchup against EVERY other team (not just their real
 * next opponent) — the dataset behind the "pick a team, see how everyone projects against them"
 * view, published as a Claude Artifact (same pattern as the NHL and NFL versions). Writes one
 * compact JSON file per team to public/grid-data/.
 */
import fs from 'node:fs';
import path from 'node:path';
import { currentSeasonEndYear } from './lib/datasets';
import { listCurrentRoster, PlayerCandidate } from './lib/players';
import { isRealTeam } from './lib/teams';
import { playerGameLog } from './matchup/history';
import { buildPlayerMatchupCore, PlayerMatchupReport } from './matchup/player';

const OUT_DIR = path.join(__dirname, '..', 'public', 'grid-data');

type GridCell = Omit<PlayerMatchupReport, 'ownHistoryVsOpponent' | 'player'> & {
  player: Pick<PlayerCandidate, 'athleteId' | 'name' | 'team' | 'position'>;
  ownHistoryVsOpponent: PlayerMatchupReport['ownHistoryVsOpponent']['summary'];
};

/** The full game log (ownHistoryVsOpponent.games) is useful depth for the one real matchup a
 * player gets in the regular app — excess weight across 29 hypothetical opponents at once, same
 * trim applied in the NHL/NFL grids. */
function trim(report: PlayerMatchupReport): GridCell {
  const { ownHistoryVsOpponent, player, ...rest } = report;
  return {
    ...rest,
    player: { athleteId: player.athleteId, name: player.name, team: player.team, position: player.position },
    ownHistoryVsOpponent: ownHistoryVsOpponent.summary,
  };
}

async function main(): Promise<void> {
  const season = currentSeasonEndYear();
  console.log(`Generating cross-team grid data for the ${season} NBA season...`);

  fs.mkdirSync(OUT_DIR, { recursive: true });

  const players = await listCurrentRoster(season);
  const teams = [...new Set(players.map((p) => p.team))].filter(isRealTeam).sort();
  console.log(`${players.length} players, ${teams.length} teams.`);

  const byTeam = new Map<string, GridCell[]>(teams.map((t) => [t, []]));

  let failed = 0;
  for (const [i, player] of players.entries()) {
    process.stdout.write(`\r[${i + 1}/${players.length}] ${player.name.padEnd(28)}`);
    try {
      const [thisSeasonGames, historyGames] = await Promise.all([
        playerGameLog(player.athleteId, [season]),
        playerGameLog(player.athleteId, [season, season - 1]),
      ]);

      const opponents = teams.filter((t) => t !== player.team);
      for (const opponent of opponents) {
        const report = await buildPlayerMatchupCore(player, opponent, season, { thisSeasonGames, historyGames });
        byTeam.get(opponent)!.push(trim(report));
      }
    } catch (err) {
      failed++;
      console.error(`\nFailed for ${player.name} (${player.athleteId}): ${(err as Error).message}`);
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
