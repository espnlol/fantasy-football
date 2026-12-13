/**
 * leaders.json: every player's projection for his team's next game, league-wide, in one small file
 * for the page's "Stat leaders" tab (one file instead of all 32 team files). Built from the team
 * files themselves, so the board always matches the player cards; called at the end of
 * generate-player-data and update-injuries.
 *
 * Usage (standalone): npx tsx pipeline/build-leaders.ts [player-data dir]
 */
import fs from 'node:fs';
import path from 'node:path';

const TEAM_FILE = /^[A-Z]{2,3}\.json$/;
export const isTeamFile = (f: string) => TEAM_FILE.test(f);

interface ProjLike { stat: string; low: number; high: number; mid?: number; typical?: number | null }

export function writeLeaders(dir: string): number {
  const index = JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8'));
  const players: unknown[] = [];
  for (const file of fs.readdirSync(dir).filter(isTeamFile).sort()) {
    const entries = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    for (const e of entries) {
      const g = e.upcomingGames?.[0];
      if (!g || !g.projections?.length) continue;
      const st = g.injuryStatus?.status && g.injuryStatus.status !== 'Healthy' ? g.injuryStatus.status : e.designatedToReturn ? 'IR-RET' : null;
      players.push({
        g: e.player.gsisId,
        n: e.player.name,
        pos: e.player.position,
        t: e.player.team,
        d: e.depthChart?.rank ?? null,
        s: st,
        o: g.opponent,
        h: g.homeAway === 'home',
        w: g.week,
        dt: g.gameDate,
        tm: g.gameTime ?? null,
        // [low, high, typical] per stat — the same numbers the card shows.
        p: Object.fromEntries((g.projections as ProjLike[]).map((p) => [p.stat, [p.low, p.high, p.typical ?? null]])),
        td: g.anytimeTd?.pct ?? null,
      });
    }
  }
  fs.writeFileSync(path.join(dir, 'leaders.json'), JSON.stringify({ generatedAt: new Date().toISOString(), week: index.week, players }));
  return players.length;
}

if (require.main === module) {
  const dir = process.argv[2] ?? path.join(__dirname, '..', 'public', 'player-data');
  console.log(`leaders.json: ${writeLeaders(dir)} players -> ${dir}`);
}
