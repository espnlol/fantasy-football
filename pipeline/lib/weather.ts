import { normalizeTeam } from './teams';
import { STADIUM_COORDS } from './stadiumCoords';

export interface GameWeather {
  tempF: number;
  windMph: number;
  precipChancePct: number;
  summary: string;
}

// Open-Meteo's free forecast API only looks ahead this far; beyond it there is nothing honest to
// show, so forecastForGame returns null (the caller falls back to the roof-only note).
const FORECAST_HORIZON_DAYS = 15;

/** nflverse's schedule `gametime` column is Eastern time regardless of the home team's own time
 * zone, so the forecast is requested pinned to America/New_York too — matching hours directly
 * without any per-stadium timezone conversion. */
const SCHEDULE_TIMEZONE = 'America/New_York';

/**
 * A same-day hourly forecast for one team's home game, from Open-Meteo (no API key, free tier).
 * Returns null on anything that isn't a clean, current forecast for an outdoor game within range:
 * missing stadium coordinates, a date outside the forecast horizon, or a failed/malformed request
 * — callers must treat this as "no live forecast available," never throw.
 */
/** One forecast per game, shared by every player card for that game. Requesting it once per player
 * (hundreds of identical calls) got some of them throttled, so players in the SAME game came out
 * with and without the forecast — and with and without its wind/cold adjustment. */
const forecastCache = new Map<string, Promise<GameWeather | null>>();

export function forecastForGame(team: string, gameDateISO: string, gameTime: string | null): Promise<GameWeather | null> {
  const key = `${normalizeTeam(team)}|${gameDateISO}|${gameTime ?? ''}`;
  let pending = forecastCache.get(key);
  if (!pending) {
    pending = fetchForecast(team, gameDateISO, gameTime);
    forecastCache.set(key, pending);
  }
  return pending;
}

async function fetchJsonWithRetry(url: string, attempts = 4): Promise<any | null> {
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url);
      if (res.ok) return await res.json();
      // Only a throttle or a server hiccup is worth retrying; anything else won't change.
      if (res.status !== 429 && res.status < 500) return null;
    } catch {
      // network blip: retry below
    }
    await new Promise((r) => setTimeout(r, 750 * 2 ** i));
  }
  return null;
}

async function fetchForecast(team: string, gameDateISO: string, gameTime: string | null): Promise<GameWeather | null> {
  const coords = STADIUM_COORDS[normalizeTeam(team)];
  if (!coords) return null;

  const gameDate = new Date(gameDateISO + 'T12:00:00Z');
  if (Number.isNaN(gameDate.getTime())) return null;
  const daysOut = Math.floor((gameDate.getTime() - Date.now()) / 86_400_000);
  if (daysOut < 0 || daysOut > FORECAST_HORIZON_DAYS) return null;

  const url =
    `https://api.open-meteo.com/v1/forecast?latitude=${coords.lat}&longitude=${coords.lon}` +
    `&hourly=temperature_2m,precipitation_probability,wind_speed_10m` +
    `&temperature_unit=fahrenheit&wind_speed_unit=mph` +
    `&start_date=${gameDateISO}&end_date=${gameDateISO}&timezone=${encodeURIComponent(SCHEDULE_TIMEZONE)}`;

  const data = await fetchJsonWithRetry(url);
  if (!data) return null;

  const hours: string[] = data?.hourly?.time ?? [];
  const temps: number[] = data?.hourly?.temperature_2m ?? [];
  const winds: number[] = data?.hourly?.wind_speed_10m ?? [];
  const precip: number[] = data?.hourly?.precipitation_probability ?? [];
  if (hours.length === 0) return null;

  const targetHour = (gameTime || '13:00').split(':')[0].padStart(2, '0');
  let idx = hours.findIndex((t) => t.endsWith(`T${targetHour}:00`));
  if (idx === -1) idx = Math.floor(hours.length / 2);
  if (temps[idx] == null || winds[idx] == null) return null;

  const tempF = Math.round(temps[idx]);
  const windMph = Math.round(winds[idx]);
  const precipChancePct = precip[idx] != null ? Math.round(precip[idx]) : 0;

  const summary =
    `${tempF}°F, ${windMph} mph wind` + (precipChancePct >= 20 ? `, ${precipChancePct}% chance of precipitation` : '');

  return { tempF, windMph, precipChancePct, summary };
}

/**
 * A simple, transparent efficiency penalty for passing-dependent stats (QB passing yards, and
 * downstream of that, WR/TE receiving yards) in real wind/cold — not a trained model, just a
 * defensible, documented heuristic. Thresholds are deliberately conservative: NFL QBs handle
 * ordinary cold and breeze fine, so this only kicks in past a real threshold, and the two
 * penalties stack (wind matters more than cold, since it directly disrupts ball flight).
 */
export function passingEfficiencyMultiplier(weather: GameWeather | null): number {
  if (!weather) return 1;
  let mult = 1;
  if (weather.windMph >= 20) mult *= 0.9;
  else if (weather.windMph >= 15) mult *= 0.95;
  if (weather.tempF <= 20) mult *= 0.96;
  return mult;
}
