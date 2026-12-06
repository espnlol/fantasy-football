/**
 * Pulls the actual weather at kickoff for every OUTDOOR game already played this season, from
 * Open-Meteo's forecast API (its past_days window reaches back ~3 months, covering the season),
 * and writes pipeline/research/game-weather-<season>.json — the input for testing how rain, wind
 * and cold really moved stats (research/weather-study.ts). Needs network access to
 * api.open-meteo.com (the weather environment).
 *
 * Usage: npx tsx pipeline/research/fetch-game-weather.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { Datasets, currentSeason } from '../lib/datasets';
import { normalizeTeam } from '../lib/teams';
import { STADIUM_COORDS } from '../lib/stadiumCoords';

interface GameWeatherRow {
  gameId: string;
  week: number;
  home: string;
  away: string;
  gameday: string;
  kickoff: string;
  roof: string;
  tempF: number | null;
  windMph: number | null;
  /** Precipitation over kickoff hour + the next 3 hours, inches. */
  precipIn: number | null;
  snowIn: number | null;
}

async function fetchJson(url: string): Promise<any | null> {
  for (let i = 0; i < 4; i++) {
    try {
      const res = await fetch(url);
      if (res.ok) return await res.json();
      if (res.status !== 429 && res.status < 500) return null;
    } catch {
      /* retry */
    }
    await new Promise((r) => setTimeout(r, 1000 * 2 ** i));
  }
  return null;
}

async function main(): Promise<void> {
  const season = currentSeason();
  const { rows } = await Datasets.games();
  const played = rows.filter(
    (g) => Number(g.season) === season && g.game_type === 'REG' && (g.home_score || g.away_score) && (g.roof === 'outdoors' || g.roof === 'open'),
  );
  console.log(`${played.length} played outdoor games`);
  // One request per stadium covering the whole window, rather than one per game.
  const byHome = new Map<string, typeof played>();
  for (const g of played) {
    const h = normalizeTeam(g.home_team);
    byHome.set(h, [...(byHome.get(h) ?? []), g]);
  }
  const out: GameWeatherRow[] = [];
  for (const [home, games] of byHome) {
    const c = STADIUM_COORDS[home];
    if (!c) continue;
    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${c.lat}&longitude=${c.lon}` +
      `&hourly=temperature_2m,precipitation,snowfall,wind_speed_10m&temperature_unit=fahrenheit&wind_speed_unit=mph&precipitation_unit=inch` +
      `&past_days=92&forecast_days=1&timezone=America%2FNew_York`;
    const data = await fetchJson(url);
    const times: string[] = data?.hourly?.time ?? [];
    for (const g of games) {
      const hour = (g.gametime || '13:00').split(':')[0].padStart(2, '0');
      const i = times.indexOf(`${g.gameday}T${hour}:00`);
      const pick = (k: string, j: number) => (i >= 0 && data.hourly[k]?.[j] != null ? Number(data.hourly[k][j]) : null);
      const window = i >= 0 ? [i, i + 1, i + 2, i + 3] : [];
      const sum = (k: string) => (window.length ? Math.round(window.reduce((s, j) => s + (pick(k, j) ?? 0), 0) * 100) / 100 : null);
      out.push({
        gameId: g.game_id,
        week: Number(g.week),
        home,
        away: normalizeTeam(g.away_team),
        gameday: g.gameday,
        kickoff: g.gametime,
        roof: g.roof,
        tempF: pick('temperature_2m', i),
        windMph: pick('wind_speed_10m', i),
        precipIn: sum('precipitation'),
        snowIn: sum('snowfall'),
      });
    }
    console.log(`${home}: ${games.length} games${data ? '' : ' (FETCH FAILED)'}`);
  }
  const file = path.join(__dirname, `game-weather-${season}.json`);
  fs.writeFileSync(file, JSON.stringify(out, null, 1));
  const covered = out.filter((r) => r.precipIn != null).length;
  console.log(`Wrote ${out.length} games (${covered} with weather) to ${file}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
