/**
 * Precomputes, per team, the full menu of individual defenders a grid viewer can drill into:
 * cornerbacks and linebacker/safety coverage defenders (for WR/TE) and pass rushers (for RB/QB).
 * Separate from the per-player grid files because this data is opponent-TEAM-specific, not
 * player-specific — embedding it in every single player's cell would repeat the same handful of
 * defenders across hundreds of rows for nothing. Writes public/grid-data/defense/<TEAM>.json.
 *
 * Pass rushers keep their full vsTierBreakdown (every O-line tier) here, unlike the main grid
 * cells (which only keep the one tier relevant to that specific offensive player) — this file
 * doesn't know which offensive player will look it up, so the client picks the right slice at
 * drill-down time from whichever player's own O-line tier is on screen.
 */
import fs from 'node:fs';
import path from 'node:path';
import { currentSeason } from './lib/datasets';
import { listRosterPlayers } from './lib/players';
import { normalizeTeam } from './lib/teams';
import { cornerbackOptionsForTeam, linebackerSafetyOptionsForTeam } from './matchup/defenderPercentiles';
import { passRushProductionForTeam } from './matchup/passRush';

const OUT_DIR = path.join(__dirname, '..', 'public', 'grid-data', 'defense');
const TRACKED_POSITIONS = ['WR', 'RB', 'QB', 'TE'];

async function main(): Promise<void> {
  const season = currentSeason();
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const players = await listRosterPlayers(season, TRACKED_POSITIONS);
  const teams = [...new Set(players.map((p) => normalizeTeam(p.team)))].sort();
  console.log(`Generating defense personnel for ${teams.length} teams...`);

  let totalBytes = 0;
  for (const [i, team] of teams.entries()) {
    process.stdout.write(`\r[${i + 1}/${teams.length}] ${team}`);
    const [cornerbacks, coverageDefenders, passRushers] = await Promise.all([
      cornerbackOptionsForTeam(team, season, teams),
      linebackerSafetyOptionsForTeam(team, season, teams),
      passRushProductionForTeam(team, season),
    ]);

    const payload = {
      team,
      cornerbacks,
      coverageDefenders,
      passRushers: passRushers.map((r) => ({
        pfrPlayerId: r.pfrPlayerId,
        name: r.name,
        games: r.games,
        pressureRatePct: r.pressureRatePct,
        vsTierBreakdown: r.vsTierBreakdown,
      })),
    };
    const json = JSON.stringify(payload);
    totalBytes += json.length;
    fs.writeFileSync(path.join(OUT_DIR, `${team}.json`), json);
  }
  process.stdout.write('\n');
  console.log(`Done. Wrote ${teams.length} team files (${(totalBytes / 1024).toFixed(0)} KB total) to ${OUT_DIR}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
