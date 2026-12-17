import fs from 'node:fs';
import path from 'node:path';
import { parseParquet, ParquetRow } from './parquet';

/**
 * All NBA data here comes from sportsdataverse/sportsdataverse-data (the hoopR-nba-data build) —
 * a GitHub-released, MIT-licensed compilation built from ESPN's own public API (not stats.nba.com,
 * which blocks cloud-hosted IPs and has murkier automated-reuse terms). Files are plain Parquet,
 * served as ordinary GitHub release assets — no API key, no scraping, reachable with a plain
 * HTTPS GET. Same honest caveat as the NHL project: the MIT license covers this repackaging, not
 * ESPN's own underlying data — this tool runs locally, for your own non-commercial use.
 */
const RELEASE_BASE = 'https://github.com/sportsdataverse/sportsdataverse-data/releases/download';
const CACHE_DIR = path.join(__dirname, '..', '..', '.cache');

const HOUR = 60 * 60 * 1000;

/** Memoizes the parsed result in memory for the life of the process — the cross-team grid asks
 * for the same season's file hundreds of times (once per player), so without this a single run
 * would re-parse the same multi-MB parquet file hundreds of times. Lesson learned the hard way
 * on the NHL build: cache the raw bytes on disk, not the parsed rows (a wide parquet file turned
 * into JSON balloons 40-50x — slow to write, slow to re-read, heavy in memory for no benefit). */
const inMemoryCache = new Map<string, Promise<ParquetRow[]>>();

function fetchParquetCached(tag: string, filename: string, cacheKey: string, ttlMs: number, columns?: string[], force = false): Promise<ParquetRow[]> {
  if (!force) {
    const cached = inMemoryCache.get(cacheKey);
    if (cached) return cached;
  }
  const promise = fetchAndParse(tag, filename, cacheKey, ttlMs, columns, force);
  inMemoryCache.set(cacheKey, promise);
  return promise;
}

async function fetchAndParse(tag: string, filename: string, cacheKey: string, ttlMs: number, columns: string[] | undefined, force: boolean): Promise<ParquetRow[]> {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const cachePath = path.join(CACHE_DIR, `${cacheKey}.parquet`);

  if (!force && fs.existsSync(cachePath) && Date.now() - fs.statSync(cachePath).mtimeMs < ttlMs) {
    return parseParquet(toArrayBuffer(fs.readFileSync(cachePath)), columns);
  }

  const url = `${RELEASE_BASE}/${tag}/${filename}`;
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = await res.arrayBuffer();
    fs.writeFileSync(cachePath, Buffer.from(buf));
    return parseParquet(buf, columns);
  } catch (err) {
    if (fs.existsSync(cachePath)) {
      console.warn(`[datasets] Fetch failed for ${url} (${(err as Error).message}); using stale cache.`);
      return parseParquet(toArrayBuffer(fs.readFileSync(cachePath)), columns);
    }
    throw new Error(`Failed to fetch ${url}: ${(err as Error).message}`);
  }
}

function toArrayBuffer(buf: Buffer): ArrayBuffer {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
}

/** sportsdataverse's own convention: a season is named by its END year (2027 = the 2026-27 season),
 * same as the NHL release. The NBA's own regular season runs late Oct - mid Apr. */
export function currentSeasonEndYear(today: Date = new Date()): number {
  const y = today.getUTCFullYear();
  const m = today.getUTCMonth() + 1;
  return m >= 8 ? y + 1 : y; // Aug+ already belongs to the next season's training camp/preseason
}

export const Datasets = {
  /** Per-player, per-game box score — already carries opponent_team_abbreviation denormalized
   * into each row, so (unlike the NHL build) no separate schedule join is needed anywhere here. */
  playerBox: (season: number, force = false) =>
    fetchParquetCached('espn_nba_player_boxscores', `player_box_${season}.parquet`, `player_box_${season}`, 6 * HOUR, undefined, force),

  /** Per-team, per-game box score (FGA/FTA/TOV/rebounds, used to estimate pace/possessions). */
  teamBox: (season: number, force = false) =>
    fetchParquetCached('espn_nba_team_boxscores', `team_box_${season}.parquet`, `team_box_${season}`, 6 * HOUR, undefined, force),
};
