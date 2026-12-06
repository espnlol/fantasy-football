import { normalizeTeam } from './teams';
import { STADIUM_COORDS } from './stadiumCoords';

export interface GameWeather {
  tempF: number;
  windMph: number;
  precipChancePct: number;
  /** Forecast precipitation over kickoff hour + the next 3, inches (older data files lack it). */
  precipIn?: number;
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

  // Whole calendar days from today (Eastern) to the game date — so a game later TODAY is 0 days
  // out and keeps its forecast. (Measuring from a fixed hour dropped same-day forecasts for any
  // refresh run after 7am ET on game day.)
  const gameDay = Date.parse(gameDateISO + 'T00:00:00Z');
  if (Number.isNaN(gameDay)) return null;
  const todayISO = new Intl.DateTimeFormat('en-CA', { timeZone: SCHEDULE_TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const daysOut = Math.round((gameDay - Date.parse(todayISO + 'T00:00:00Z')) / 86_400_000);
  if (daysOut < 0 || daysOut > FORECAST_HORIZON_DAYS) return null;

  const url =
    `https://api.open-meteo.com/v1/forecast?latitude=${coords.lat}&longitude=${coords.lon}` +
    `&hourly=temperature_2m,precipitation_probability,precipitation,wind_speed_10m` +
    `&temperature_unit=fahrenheit&wind_speed_unit=mph&precipitation_unit=inch` +
    `&start_date=${gameDateISO}&end_date=${gameDateISO}&timezone=${encodeURIComponent(SCHEDULE_TIMEZONE)}`;

  const data = await fetchJsonWithRetry(url);
  if (!data) return null;

  const hours: string[] = data?.hourly?.time ?? [];
  const temps: number[] = data?.hourly?.temperature_2m ?? [];
  const winds: number[] = data?.hourly?.wind_speed_10m ?? [];
  const precip: number[] = data?.hourly?.precipitation_probability ?? [];
  const amounts: number[] = data?.hourly?.precipitation ?? [];
  if (hours.length === 0) return null;

  const targetHour = (gameTime || '13:00').split(':')[0].padStart(2, '0');
  let idx = hours.findIndex((t) => t.endsWith(`T${targetHour}:00`));
  if (idx === -1) idx = Math.floor(hours.length / 2);
  if (temps[idx] == null || winds[idx] == null) return null;

  const tempF = Math.round(temps[idx]);
  const windMph = Math.round(winds[idx]);
  const precipChancePct = precip[idx] != null ? Math.round(precip[idx]) : 0;
  const precipIn = Math.round([idx, idx + 1, idx + 2, idx + 3].reduce((s, j) => s + (amounts[j] ?? 0), 0) * 100) / 100;

  const summary =
    `${tempF}°F, ${windMph} mph wind` +
    (precipChancePct >= 20 ? `, ${precipChancePct}% chance of precipitation` : '') +
    (precipIn >= 0.02 ? ` (~${precipIn} in expected during the game)` : '');

  return { tempF, windMph, precipChancePct, precipIn, summary };
}

/**
 * A simple, transparent efficiency penalty for passing-dependent stats (QB passing yards, and
 * downstream of that, WR/TE receiving yards) in real wind/cold — not a trained model, just a
 * defensible, documented heuristic. Thresholds are deliberately conservative: NFL QBs handle
 * ordinary cold and breeze fine, so this only kicks in past a real threshold, and the two
 * penalties stack (wind matters more than cold, since it directly disrupts ball flight).
 */
/**
 * Rain, measured on this season's played outdoor games (research/weather-study.ts): in games
 * with 0.1+ in during the game, passing and receiving came in ~21-26% under dry-game levels
 * (attempts ~11% under). Only 7 such games, so this uses HALF the measured effect, scaled by how
 * much rain is forecast (full at 0.1+ in, none when dry). Rushing went UP in rain, but a fitted
 * rushing boost overshot when tested on later weeks, so rushing is left alone for now.
 */
const RAIN_EFFECT: Record<string, number> = {
  passYards: -0.12,
  completions: -0.13,
  attempts: -0.05,
  passRushYards: -0.1,
  longestPass: -0.06,
  recYards: -0.12,
  receptions: -0.1,
};
export const FULL_RAIN_INCHES = 0.1;

export function rainIntensity(weather: GameWeather | null): number {
  const p = weather?.precipIn ?? 0;
  return Math.max(0, Math.min(1, p / FULL_RAIN_INCHES));
}

export function rainMultiplier(stat: string, weather: GameWeather | null): number {
  const effect = RAIN_EFFECT[stat];
  return effect ? 1 + effect * rainIntensity(weather) : 1;
}

export function passingEfficiencyMultiplier(weather: GameWeather | null): number {
  if (!weather) return 1;
  let mult = 1;
  if (weather.windMph >= 20) mult *= 0.9;
  else if (weather.windMph >= 15) mult *= 0.95;
  if (weather.tempF <= 20) mult *= 0.96;
  return mult;
}
