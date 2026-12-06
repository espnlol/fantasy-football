/**
 * When a regular has ALREADY been out a while (he didn't play in either of the last two weeks),
 * how should the players who replaced him be projected? Compares, on played games:
 *   base  - the backup's own last-4 average (no boost)
 *   boost - base + the live vacancy boost (RB: 30% of the missing carries, 70% to the top back;
 *           QB: 40% of the missing attempts to the next QB) — what the live model does today
 *   role  - the backup's average over only the games since the regular's last game
 * The vacancy rule itself was measured on fresh absences (the regular played in one of the two
 * previous weeks); this checks the stale case it currently also gets applied to.
 *
 * Usage: npx tsx pipeline/research/backup-study.ts
 */
import { Datasets, currentSeason } from '../lib/datasets';
import { normalizeTeam } from '../lib/teams';
import { VACANCY } from '../matchup/vacancy';

type G = { week: number; carries: number; attempts: number; rushYards: number; passYards: number; completions: number };
(async () => {
  const season = currentSeason();
  const { rows } = await Datasets.playerStats();
  const logs = new Map<string, { pos: string; team: string; name: string; games: Map<number, G> }>();
  const teamWeeks = new Set<string>();
  for (const r of rows) {
    if (Number(r.season) !== season || r.season_type !== 'REG' || !['RB', 'QB'].includes(r.position)) continue;
    const team = normalizeTeam(r.recent_team);
    teamWeeks.add(`${team}|${r.week}`);
    const key = `${r.player_id}|${team}`;
    const e = logs.get(key) ?? { pos: r.position, team, name: r.player_display_name, games: new Map() };
    e.games.set(Number(r.week), { week: Number(r.week), carries: +r.carries || 0, attempts: +r.attempts || 0, rushYards: +r.rushing_yards || 0, passYards: +r.passing_yards || 0, completions: +r.completions || 0 });
    logs.set(key, e);
  }
  const avg = (gs: G[], k: keyof G) => (gs.length ? gs.reduce((s, g) => s + (g[k] as number), 0) / gs.length : 0);
  const groups = [
    { pos: 'RB', vol: 'carries' as keyof G, yds: 'rushYards' as keyof G, regular: 6 },
    { pos: 'QB', vol: 'attempts' as keyof G, yds: 'passYards' as keyof G, regular: 15 },
  ];
  for (const grp of groups) {
    const acc = { fresh: { n: 0, base: 0, boost: 0 }, stale: { n: 0, base: 0, boost: 0, role: 0, roleYds: 0, boostYds: 0, baseYds: 0 } };
    const examples: string[] = [];
    for (const tw of teamWeeks) {
      const [team, wkS] = tw.split('|');
      const wk = Number(wkS);
      if (wk < 4) continue;
      const members = [...logs.values()].filter((e) => e.team === team && e.pos === grp.pos);
      const prior = members.map((e) => ({ e, gs: [...e.games.values()].filter((g) => g.week < wk).sort((a, b) => a.week - b.week) })).filter((x) => x.gs.length >= 1);
      const regularsOut = prior.filter((x) => x.gs.length >= 3 && !x.e.games.has(wk) && avg(x.gs.slice(-4), grp.vol) >= grp.regular);
      for (const out of regularsOut) {
        const last = out.gs[out.gs.length - 1].week;
        const fresh = last >= wk - 2;
        if (!fresh && last < wk - 6) continue; // long gone (season-ending / traded): not this question
        const V = avg(out.gs.slice(-4), grp.vol);
        const present = prior.filter((x) => x !== out && x.e.games.has(wk)).map((x) => ({ x, base: avg(x.gs.slice(-4), grp.vol) }));
        if (!present.length) continue;
        present.sort((a, b) => b.base - a.base);
        const rest = present.slice(1).reduce((s, p) => s + p.base, 0);
        present.forEach((p, i) => {
          const add =
            grp.pos === 'QB'
              ? i === 0 ? V * VACANCY.qbShareToBackup : 0
              : i === 0 ? V * VACANCY.rbShareToTeammates * (present.length > 1 ? VACANCY.rbTopBackupShare : 1) : rest > 0 ? V * VACANCY.rbShareToTeammates * (1 - VACANCY.rbTopBackupShare) * (p.base / rest) : 0;
          if (grp.pos === 'QB' && i > 0) return; // only the QB who actually stepped in
          const act = p.x.e.games.get(wk)![grp.vol] as number;
          const actY = p.x.e.games.get(wk)![grp.yds] as number;
          const ypv = (() => { const v = p.x.gs.reduce((s, g) => s + (g[grp.vol] as number), 0); return v > 0 ? p.x.gs.reduce((s, g) => s + (g[grp.yds] as number), 0) / v : 0; })();
          if (fresh) {
            acc.fresh.n++;
            acc.fresh.base += Math.abs(act - p.base);
            acc.fresh.boost += Math.abs(act - (p.base + add));
          } else {
            const roleGames = p.x.gs.filter((g) => g.week > last);
            if (!roleGames.length) return;
            const role = avg(roleGames, grp.vol);
            const roleY = avg(roleGames, grp.yds);
            const s = acc.stale;
            s.n++;
            s.base += Math.abs(act - p.base);
            s.boost += Math.abs(act - (p.base + add));
            s.role += Math.abs(act - role);
            s.baseYds += Math.abs(actY - avg(p.x.gs.slice(-4), grp.yds));
            s.boostYds += Math.abs(actY - (avg(p.x.gs.slice(-4), grp.yds) + add * ypv));
            s.roleYds += Math.abs(actY - roleY);
            if (examples.length < 12 && (grp.pos === 'QB' || i === 0)) examples.push(`wk${wk} ${team} ${p.x.e.name} (for ${out.e.name}, out since wk${last + 1}): base ${p.base.toFixed(1)} boost ${(p.base + add).toFixed(1)} role ${role.toFixed(1)} actual ${act}`);
          }
        });
      }
    }
    const f = acc.fresh, s = acc.stale;
    console.log(`\n${grp.pos} ${String(grp.vol)} — average miss`);
    console.log(`  fresh absence (regular played in one of the last 2 weeks), n${f.n}: no boost ${(f.base / f.n).toFixed(2)} | live boost ${(f.boost / f.n).toFixed(2)}`);
    console.log(`  already out 2+ weeks, n${s.n}: no boost ${(s.base / s.n).toFixed(2)} | live boost ${(s.boost / s.n).toFixed(2)} | games since he took over ${(s.role / s.n).toFixed(2)}`);
    console.log(`    ${String(grp.yds)}: no boost ${(s.baseYds / s.n).toFixed(1)} | live boost ${(s.boostYds / s.n).toFixed(1)} | games since ${(s.roleYds / s.n).toFixed(1)}`);
    examples.forEach((e) => console.log('   ', e));
  }
})();
