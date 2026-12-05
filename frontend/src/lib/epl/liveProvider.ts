// Guard: keep live provider strictly out of client/browser bundles
if (typeof window !== 'undefined') {
  throw new Error('EPL live provider is server-only and cannot be imported or executed in browser bundles.');
}

import type {
  EplMatch,
  EplSnapshotV1,
  EplStandingRow,
  EplTeam,
  MatchStatus,
} from './types';
import {
  isSnapshotStale,
  loadEplSnapshot,
  type EplSnapshotResult,
  type LoadEplSnapshotOptions,
} from './loader';

const DEFAULT_BASE_URL = 'https://api.football-data.org/v4';
const DEFAULT_REVALIDATE_SECONDS = 3600; // 1 hour
const DEFAULT_TIMEOUT_MS = 10_000;

const CANONICAL_TEAM_SLUGS: Record<number, string> = {
  57: 'arsenal',
  58: 'aston-villa',
  61: 'chelsea',
  62: 'everton',
  63: 'fulham',
  64: 'liverpool',
  65: 'man-city',
  66: 'man-united',
  67: 'newcastle',
  73: 'tottenham',
  76: 'wolves',
  338: 'leicester-city',
  340: 'southampton',
  349: 'ipswich-town',
  351: 'nottingham-forest',
  354: 'crystal-palace',
  356: 'sheffield-united',
  397: 'brighton',
  402: 'brentford',
  563: 'west-ham',
  1044: 'bournemouth',
};

interface CachedSnapshotEntry {
  snapshot: EplSnapshotV1;
  cachedAtMs: number;
}

// Module-level last-known-good cache (survives across warm serverless invocations)
let lastKnownGood: CachedSnapshotEntry | null = null;
let inFlightFetch: Promise<EplSnapshotV1> | null = null;

function slugifyTeamName(name: string): string {
  return name
    .replace(/\bFC\b|\bAFC\b/gi, '')
    .replace(/[^\w\s-]/g, '')
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-');
}

function resolveTeamId(providerId: number, shortName: string, fullName: string): string {
  if (Object.hasOwn(CANONICAL_TEAM_SLUGS, providerId)) {
    return CANONICAL_TEAM_SLUGS[providerId];
  }
  if (shortName) {
    return slugifyTeamName(shortName);
  }
  return slugifyTeamName(fullName);
}

function getRevalidateSeconds(): number {
  const raw = process.env.EPL_REVALIDATE_SECONDS;
  if (!raw) return DEFAULT_REVALIDATE_SECONDS;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 60 ? parsed : DEFAULT_REVALIDATE_SECONDS;
}

export function getLiveProviderApiKey(): string {
  return (process.env.FOOTBALL_DATA_API_KEY || process.env.X_AUTH_TOKEN || '').trim();
}

async function fetchJsonWithTimeout(
  url: string,
  apiKey: string,
  revalidateSeconds: number
): Promise<{ data: any; lastModified: string | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      headers: {
        'X-Auth-Token': apiKey,
        Accept: 'application/json',
        'User-Agent': 'DataTurf-LiveLoader/1.0',
      },
      next: { revalidate: revalidateSeconds },
      signal: controller.signal,
    });

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(`football-data.org HTTP ${response.status}: ${body.slice(0, 200)}`);
    }

    const lastModified = response.headers.get('last-modified');
    const data = await response.json();
    return { data, lastModified };
  } finally {
    clearTimeout(timer);
  }
}

function parseSeasonYears(standingsRaw: any, matchesRaw: any): { startYear: number; endYear: number } {
  const seasonObj = standingsRaw?.season || matchesRaw?.matches?.[0]?.season;
  if (typeof seasonObj?.startDate === 'string' && seasonObj.startDate.length >= 4) {
    const startYear = Number.parseInt(seasonObj.startDate.slice(0, 4), 10);
    if (Number.isFinite(startYear)) {
      const endYear =
        typeof seasonObj?.endDate === 'string' && seasonObj.endDate.length >= 4
          ? Number.parseInt(seasonObj.endDate.slice(0, 4), 10)
          : startYear + 1;
      return {
        startYear,
        endYear: Number.isFinite(endYear) ? endYear : startYear + 1,
      };
    }
  }

  const envSeason = Number.parseInt(process.env.EPL_SEASON || '', 10);
  if (Number.isFinite(envSeason)) {
    return { startYear: envSeason, endYear: envSeason + 1 };
  }

  const now = new Date();
  const startYear = now.getUTCMonth() >= 6 ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
  return { startYear, endYear: startYear + 1 };
}

export function normalizeProviderPayload(
  standingsRaw: any,
  matchesRaw: any,
  providerUpdatedAt: string | null = null
): EplSnapshotV1 {
  if (!standingsRaw || !Array.isArray(standingsRaw.standings)) {
    throw new Error("Invalid standings payload: 'standings' list missing.");
  }
  if (!matchesRaw || !Array.isArray(matchesRaw.matches)) {
    throw new Error("Invalid matches payload: 'matches' list missing.");
  }

  const totalStanding =
    standingsRaw.standings.find((s: any) => s?.type === 'TOTAL') ?? standingsRaw.standings[0];
  const totalTable: any[] = totalStanding?.table;
  if (!Array.isArray(totalTable) || totalTable.length === 0) {
    throw new Error('No valid standings table found in provider payload.');
  }

  const { startYear, endYear } = parseSeasonYears(standingsRaw, matchesRaw);

  const teamsMap: Record<string, EplTeam> = {};
  const providerTeamIdToLocalId = new Map<number, string>();

  for (const entry of totalTable) {
    const teamInfo = entry?.team;
    if (!teamInfo || typeof teamInfo !== 'object' || typeof teamInfo.id !== 'number') {
      throw new Error('Standings entry missing valid team object or provider ID.');
    }

    const providerId: number = teamInfo.id;
    const fullName: string = teamInfo.name || 'Unknown FC';
    const shortName: string = teamInfo.shortName || fullName;
    const tla: string = teamInfo.tla || shortName.slice(0, 3).toUpperCase();
    const crestUrl: string | null = typeof teamInfo.crest === 'string' ? teamInfo.crest : null;

    const localId = resolveTeamId(providerId, shortName, fullName);

    if (Object.hasOwn(teamsMap, localId) && teamsMap[localId].providerTeamId !== providerId) {
      throw new Error(`Local ID collision for team slug: ${localId}`);
    }
    if (providerTeamIdToLocalId.has(providerId) && providerTeamIdToLocalId.get(providerId) !== localId) {
      throw new Error(`Duplicate provider team ID ${providerId} in standings.`);
    }

    providerTeamIdToLocalId.set(providerId, localId);
    teamsMap[localId] = {
      id: localId,
      providerTeamId: providerId,
      name: fullName,
      shortName,
      tla,
      crestUrl,
    };
  }

  const normalizedStandings: EplStandingRow[] = [];
  const seenPositions = new Set<number>();

  for (const row of totalTable) {
    const pos = row?.position;
    if (typeof pos !== 'number' || !Number.isInteger(pos) || pos <= 0 || seenPositions.has(pos)) {
      throw new Error(`Invalid or duplicate table position ${String(pos)} in standings.`);
    }
    seenPositions.add(pos);

    const teamId = providerTeamIdToLocalId.get(row.team.id);
    if (!teamId) {
      throw new Error(`Unknown team ID ${String(row.team.id)} in standings.`);
    }

    normalizedStandings.push({
      position: pos,
      teamId,
      playedGames: Number(row.playedGames ?? 0),
      won: Number(row.won ?? 0),
      draw: Number(row.draw ?? 0),
      lost: Number(row.lost ?? 0),
      points: Number(row.points ?? 0),
      goalsFor: Number(row.goalsFor ?? 0),
      goalsAgainst: Number(row.goalsAgainst ?? 0),
      goalDifference: Number(row.goalDifference ?? 0),
      form: typeof row.form === 'string' ? row.form : null,
    });
  }

  normalizedStandings.sort((a, b) => a.position - b.position);

  const normalizedMatches: EplMatch[] = [];
  const seenMatchIds = new Set<string>();
  const seenProviderMatchIds = new Set<number>();

  let completedCount = 0;
  let scheduledCount = 0;
  let postponedCount = 0;
  let cancelledCount = 0;
  let unknownCount = 0;

  let firstKickoff: string | null = null;
  let lastKickoff: string | null = null;

  for (const m of matchesRaw.matches) {
    const provMatchId = m?.id;
    if (typeof provMatchId !== 'number' || seenProviderMatchIds.has(provMatchId)) {
      throw new Error(`Invalid or duplicate provider match ID: ${String(provMatchId)}`);
    }
    seenProviderMatchIds.add(provMatchId);

    const matchId = `PL-${startYear}-M${provMatchId}`;
    if (seenMatchIds.has(matchId)) {
      throw new Error(`Duplicate generated match ID: ${matchId}`);
    }
    seenMatchIds.add(matchId);

    const utcDate = m?.utcDate;
    if (typeof utcDate !== 'string' || !utcDate) {
      throw new Error(`Match ${matchId} missing valid utcDate.`);
    }

    if (firstKickoff === null || utcDate < firstKickoff) firstKickoff = utcDate;
    if (lastKickoff === null || utcDate > lastKickoff) lastKickoff = utcDate;

    const homeProvId = m?.homeTeam?.id;
    const awayProvId = m?.awayTeam?.id;
    const homeTeamId = providerTeamIdToLocalId.get(homeProvId);
    const awayTeamId = providerTeamIdToLocalId.get(awayProvId);

    if (!homeTeamId || !awayTeamId) {
      throw new Error(`Match ${matchId} references unknown team provider ID.`);
    }

    const rawStatus = String(m?.status || '').toUpperCase();
    let status: MatchStatus;
    if (rawStatus === 'FINISHED' || rawStatus === 'AWARDED') {
      status = 'COMPLETED';
      completedCount += 1;
    } else if (rawStatus === 'SCHEDULED' || rawStatus === 'TIMED') {
      status = 'SCHEDULED';
      scheduledCount += 1;
    } else if (rawStatus === 'POSTPONED') {
      status = 'POSTPONED';
      postponedCount += 1;
    } else if (rawStatus === 'CANCELLED') {
      status = 'CANCELLED';
      cancelledCount += 1;
    } else {
      status = 'UNKNOWN';
      unknownCount += 1;
    }

    const fullTime = m?.score?.fullTime || {};
    const halfTime = m?.score?.halfTime || {};

    let homeScore: number | null = fullTime.home ?? null;
    let awayScore: number | null = fullTime.away ?? null;

    if (status === 'COMPLETED') {
      if (
        typeof homeScore !== 'number' ||
        !Number.isInteger(homeScore) ||
        typeof awayScore !== 'number' ||
        !Number.isInteger(awayScore)
      ) {
        throw new Error(`Completed match ${matchId} has invalid score.`);
      }
    } else {
      homeScore = null;
      awayScore = null;
    }

    normalizedMatches.push({
      id: matchId,
      providerMatchId: provMatchId,
      matchday: Number(m?.matchday ?? 0),
      kickoffUtc: utcDate,
      status,
      homeTeamId,
      awayTeamId,
      score: {
        home: homeScore,
        away: awayScore,
        halfTime: {
          home: status === 'COMPLETED' && typeof halfTime.home === 'number' ? halfTime.home : null,
          away: status === 'COMPLETED' && typeof halfTime.away === 'number' ? halfTime.away : null,
        },
      },
    });
  }

  normalizedMatches.sort(
    (a, b) => a.kickoffUtc.localeCompare(b.kickoffUtc) || a.id.localeCompare(b.id)
  );

  return {
    schemaVersion: '1.0.0',
    provenance: 'provider',
    isDemo: false,
    competition: {
      id: 'PL',
      name: 'Premier League',
      code: 'PL',
    },
    season: {
      startYear,
      endYear,
      label: `${startYear}/${endYear}`,
    },
    source: 'football-data.org',
    attribution: 'Data provided by football-data.org',
    fetchedAt: new Date().toISOString(),
    sourceUpdatedAt: providerUpdatedAt,
    coverage: {
      windowStart: firstKickoff,
      windowEnd: lastKickoff,
      totalMatches: normalizedMatches.length,
      completedMatches: completedCount,
      scheduledMatches: scheduledCount,
      postponedMatches: postponedCount,
      cancelledMatches: cancelledCount,
      unknownMatches: unknownCount,
    },
    teams: teamsMap,
    standings: normalizedStandings,
    matches: normalizedMatches,
  };
}

/**
 * Fetches and normalizes live Premier League standings & matches from football-data.org.
 * Uses Next.js Data Cache (revalidate) + in-memory TTL + last-known-good fallback.
 */
export async function fetchLiveEplSnapshot(): Promise<EplSnapshotV1 | null> {
  const apiKey = getLiveProviderApiKey();
  if (!apiKey) {
    return null;
  }

  const revalidateSeconds = getRevalidateSeconds();
  const now = Date.now();

  if (lastKnownGood && now - lastKnownGood.cachedAtMs < revalidateSeconds * 1000) {
    return lastKnownGood.snapshot;
  }

  if (inFlightFetch) {
    try {
      return await inFlightFetch;
    } catch {
      return lastKnownGood?.snapshot ?? null;
    }
  }

  const seasonQuery = process.env.EPL_SEASON ? `?season=${encodeURIComponent(process.env.EPL_SEASON)}` : '';
  const baseUrl = (process.env.FOOTBALL_DATA_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const standingsUrl = `${baseUrl}/competitions/PL/standings${seasonQuery}`;
  const matchesUrl = `${baseUrl}/competitions/PL/matches${seasonQuery}`;

  inFlightFetch = (async () => {
    const [standingsRes, matchesRes] = await Promise.all([
      fetchJsonWithTimeout(standingsUrl, apiKey, revalidateSeconds),
      fetchJsonWithTimeout(matchesUrl, apiKey, revalidateSeconds),
    ]);

    const providerUpdatedAt = matchesRes.lastModified || standingsRes.lastModified;
    const snapshot = normalizeProviderPayload(
      standingsRes.data,
      matchesRes.data,
      providerUpdatedAt
    );

    lastKnownGood = { snapshot, cachedAtMs: Date.now() };
    return snapshot;
  })();

  try {
    return await inFlightFetch;
  } catch (err) {
    console.error('[epl/liveProvider] Failed to refresh live Premier League snapshot:', err);
    return lastKnownGood?.snapshot ?? null;
  } finally {
    inFlightFetch = null;
  }
}

/**
 * Async server-only snapshot loader that prefers cached live football-data.org data
 * when FOOTBALL_DATA_API_KEY is configured, falling back to local snapshot files
 * (and demo fixtures when allowDemo is true).
 */
export async function loadLiveEplSnapshot(options?: LoadEplSnapshotOptions): Promise<EplSnapshotResult> {
  if (!options?.customPath) {
    const liveSnapshot = await fetchLiveEplSnapshot();
    if (liveSnapshot) {
      return {
        snapshot: liveSnapshot,
        status: 'ready',
        isStale: isSnapshotStale(liveSnapshot, options?.maxAgeHours),
        isDemo: false,
      };
    }
  }

  return loadEplSnapshot(options);
}
