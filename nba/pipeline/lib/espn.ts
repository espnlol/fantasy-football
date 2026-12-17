/**
 * ESPN's public site API (no key): upcoming schedule, team rosters and the league injury report.
 * Only what the NBA Player Predictor needs; every call retries a few times.
 */
const BASE = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba';

async function getJson(url: string, attempts = 4): Promise<any> {
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, { headers: { Accept: 'application/json' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      last = err;
      await new Promise((r) => setTimeout(r, 500 * 2 ** i));
    }
  }
  throw new Error(`ESPN fetch failed for ${url}: ${(last as Error)?.message}`);
}

export interface ScheduledGame {
  eventId: string;
  dateISO: string; // tip-off, UTC ISO
  dayET: string; // YYYY-MM-DD in Eastern time
  timeET: string; // "7:30 PM"
  home: string;
  away: string;
}

const etDay = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const etTime = (d: Date) => new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' }).format(d);

/** Games not yet started over the next `days` days (today included), Eastern dates. */
export async function upcomingGames(days = 7, now = new Date()): Promise<ScheduledGame[]> {
  const out: ScheduledGame[] = [];
  for (let i = 0; i < days; i++) {
    const day = etDay(new Date(now.getTime() + i * 86_400_000)).replace(/-/g, '');
    const sb = await getJson(`${BASE}/scoreboard?dates=${day}`);
    for (const e of sb.events ?? []) {
      const state = e.status?.type?.state ?? e.competitions?.[0]?.status?.type?.state;
      if (state !== 'pre') continue;
      const comp = e.competitions?.[0];
      const home = comp?.competitors?.find((c: any) => c.homeAway === 'home')?.team?.abbreviation;
      const away = comp?.competitors?.find((c: any) => c.homeAway === 'away')?.team?.abbreviation;
      if (!home || !away) continue;
      const d = new Date(e.date);
      out.push({ eventId: String(e.id), dateISO: d.toISOString(), dayET: etDay(d), timeET: etTime(d), home, away });
    }
  }
  return out.sort((a, b) => a.dateISO.localeCompare(b.dateISO));
}

export interface TeamInfo { abbr: string; id: string; name: string; shortName: string; color: string | null }
export async function teams(): Promise<TeamInfo[]> {
  const t = await getJson(`${BASE}/teams`);
  return (t.sports?.[0]?.leagues?.[0]?.teams ?? []).map((x: any) => ({
    abbr: x.team.abbreviation, id: String(x.team.id), name: x.team.displayName, shortName: x.team.shortDisplayName, color: x.team.color ? `#${x.team.color}` : null,
  }));
}

export interface RosterPlayer { id: number; name: string; pos: string; jersey: string | null; headshot: string | null; injuryStatus: string | null }
export async function roster(teamAbbr: string): Promise<RosterPlayer[]> {
  const r = await getJson(`${BASE}/teams/${teamAbbr.toLowerCase()}/roster`);
  return (r.athletes ?? []).map((a: any) => ({
    id: Number(a.id),
    name: a.displayName,
    pos: a.position?.abbreviation ?? '',
    jersey: a.jersey ?? null,
    headshot: a.headshot?.href ?? null,
    injuryStatus: a.injuries?.[0]?.status ?? null,
  }));
}

export interface InjuryEntry { athleteId: number; name: string; team: string; status: string; detail: string | null; comment: string | null; returnDate: string | null; updated: string | null }
/** League injury report: Out / Day-To-Day / Suspension, by athlete id (parsed from his ESPN link). */
export async function injuries(): Promise<Map<number, InjuryEntry>> {
  const j = await getJson(`${BASE}/injuries`);
  const out = new Map<number, InjuryEntry>();
  for (const t of j.injuries ?? []) {
    for (const x of t.injuries ?? []) {
      const href: string = x.athlete?.links?.find((l: any) => /\/id\/\d+/.test(l.href ?? ''))?.href ?? '';
      const m = href.match(/\/id\/(\d+)/);
      if (!m) continue;
      const d = x.details ?? {};
      const detail = [d.side, d.type, d.detail].filter(Boolean).join(' ') || null;
      out.set(Number(m[1]), {
        athleteId: Number(m[1]),
        name: x.athlete?.displayName ?? '',
        team: x.athlete?.team?.abbreviation ?? '',
        status: x.status ?? '',
        detail,
        comment: x.shortComment ?? null,
        returnDate: d.returnDate ?? null,
        updated: x.date ?? null,
      });
    }
  }
  return out;
}
