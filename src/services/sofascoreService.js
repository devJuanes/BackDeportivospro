/**
 * Sofascore — fuente extra de resultados / fixtures (amistosos, mujeres, ligas chicas).
 * API pública vía www.sofascore.com (api.sofascore.com suele 403).
 *
 * Env opcional:
 *   SOFASCORE_ENABLED=true|false (default true)
 *   SOFASCORE_BASE=https://www.sofascore.com
 *   SOFASCORE_TIMEOUT_MS=12000
 *   SOFASCORE_COOKIE=...  (si Cloudflare pide cookie de sesión)
 */
const axios = require("axios");
const logger = require("../utils/logger");
const { formatDateInTimezone, formatHourInTimezone } = require("../utils/helpers");

const DEFAULT_BASE = "https://www.sofascore.com";
/** Categorías útiles cuando el schedule global no está expuesto en www. */
const EXTRA_CATEGORY_IDS = [
  1468, // International Friendly Games Women (World)
  1, // Africa (fallback amplio)
];

const memoryCache = new Map();
const CACHE_TTL_MS = 5 * 60 * 1000;
let lastForbidLogAt = 0;
/** Tras un 403/429 de Cloudflare, no martillar la API el resto del ciclo. */
let blockedUntil = 0;

function isEnabled() {
  return String(process.env.SOFASCORE_ENABLED || "true").toLowerCase() !== "false";
}

function baseUrl() {
  return String(process.env.SOFASCORE_BASE || DEFAULT_BASE).replace(/\/$/, "");
}

function timeoutMs() {
  return Math.max(4000, Number.parseInt(process.env.SOFASCORE_TIMEOUT_MS || "12000", 10) || 12000);
}

function sofaHeaders() {
  const headers = {
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    Accept: "application/json",
    "Accept-Language": "es-ES,es;q=0.9,en;q=0.8",
    Referer: `${baseUrl()}/`,
    Origin: baseUrl(),
  };
  const cookie = String(process.env.SOFASCORE_COOKIE || "").trim();
  if (cookie) headers.Cookie = cookie;
  return headers;
}

function cacheGet(key) {
  const hit = memoryCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.ts > CACHE_TTL_MS) {
    memoryCache.delete(key);
    return null;
  }
  return hit.value;
}

function cacheSet(key, value) {
  memoryCache.set(key, { ts: Date.now(), value });
}

function logForbiddenOnce(path, status, bodySlice) {
  const now = Date.now();
  if (now - lastForbidLogAt < 15 * 60 * 1000) return;
  lastForbidLogAt = now;
  logger.warn(
    `Sofascore ${status} en ${path} (${String(bodySlice || "").slice(0, 80)}). ` +
      "Cloudflare puede bloquear el VPS; ESPN/Soccers cubren settle. Opcional: SOFASCORE_COOKIE.",
  );
}

async function sofaGet(path) {
  if (Date.now() < blockedUntil) return null;
  const url = `${baseUrl()}${path.startsWith("/") ? path : `/${path}`}`;
  try {
    const { data, status } = await axios.get(url, {
      timeout: timeoutMs(),
      headers: sofaHeaders(),
      validateStatus: () => true,
    });
    if (status === 403 || status === 429) {
      blockedUntil = Date.now() + 30 * 60 * 1000;
      logForbiddenOnce(path, status, typeof data === "string" ? data : JSON.stringify(data));
      return null;
    }
    if (status >= 400) return null;
    return data;
  } catch (error) {
    logger.warn(`Sofascore GET ${path}: ${error.message}`);
    return null;
  }
}

function mapStatus(statusObj) {
  const type = String(statusObj?.type || "").toLowerCase();
  const code = Number(statusObj?.code) || 0;
  if (type === "finished" || code === 100 || code === 110 || code === 120) return "post";
  if (type === "inprogress" || type === "live" || (code >= 5 && code < 100)) return "in";
  return "pre";
}

function scoreOf(side) {
  if (!side || typeof side !== "object") return 0;
  const n = side.current ?? side.display ?? side.normaltime ?? side.period2 ?? side.period1;
  return Number.parseInt(String(n ?? "0"), 10) || 0;
}

function mapEventToFixture(event, timezone, dateIso) {
  if (!event?.homeTeam?.name || !event?.awayTeam?.name) return null;
  const startTs = Number(event.startTimestamp) || 0;
  const when = startTs > 0 ? new Date(startTs * 1000) : null;
  if (!when || Number.isNaN(when.getTime())) return null;
  const match_date = formatDateInTimezone(when, timezone);
  if (dateIso && match_date !== dateIso) return null;
  const status = mapStatus(event.status);
  return {
    eventId: `sofa-${event.id}`,
    sport: "football",
    league:
      event.tournament?.uniqueTournament?.name ||
      event.tournament?.name ||
      "Sofascore",
    match_date,
    match_hour: formatHourInTimezone(when, timezone),
    homeTeam: event.homeTeam.name,
    awayTeam: event.awayTeam.name,
    homeGoals: scoreOf(event.homeScore),
    awayGoals: scoreOf(event.awayScore),
    status,
    minute: status === "post" ? 90 : Number(event.time?.played || event.time?.currentPeriodStartTimestamp || 0) || 0,
    source: "sofascore",
  };
}

async function fetchScheduledForDate(dateIso) {
  const cacheKey = `sched:${dateIso}`;
  const cached = cacheGet(cacheKey);
  if (cached) return cached;

  const events = [];
  const seen = new Set();

  const pushAll = (list) => {
    for (const ev of list || []) {
      const id = String(ev?.id || "");
      if (!id || seen.has(id)) continue;
      seen.add(id);
      events.push(ev);
    }
  };

  // Intentos de schedule (pueden 404 en www o 403 en api).
  for (const path of [
    `/api/v1/sport/football/scheduled-events/${dateIso}`,
    `/api/v1/sport/football/scheduled-events/${dateIso}/inverse`,
  ]) {
    const data = await sofaGet(path);
    pushAll(data?.events);
  }

  for (const catId of EXTRA_CATEGORY_IDS) {
    const data = await sofaGet(`/api/v1/category/${catId}/scheduled-events/${dateIso}`);
    pushAll(data?.events);
  }

  cacheSet(cacheKey, events);
  return events;
}

/**
 * Busca resultados de un día. Devuelve filas normalizadas (homeTeam/awayTeam/…).
 */
async function getSofaFootballFixturesForDate(dateIso) {
  if (!isEnabled() || !dateIso) return [];
  const timezone = process.env.FACTORY_TIMEZONE || "America/Bogota";
  const events = await fetchScheduledForDate(dateIso);
  const out = [];
  const seenPair = new Set();
  for (const ev of events) {
    const row = mapEventToFixture(ev, timezone, dateIso);
    if (!row) continue;
    if (row.status !== "post" && row.status !== "in" && row.homeGoals + row.awayGoals === 0) continue;
    const k = `${row.homeTeam.toLowerCase()}|${row.awayTeam.toLowerCase()}`;
    if (seenPair.has(k)) continue;
    seenPair.add(k);
    out.push(row);
  }
  if (out.length) {
    logger.info(`Sofascore: ${out.length} resultados útiles para ${dateIso}`);
  }
  return out;
}

/**
 * Resuelve marcadores por nombre de equipo (útil si el schedule del día viene vacío / bloqueado).
 * Busca el equipo en Sofa y revisa últimos partidos del día.
 */
async function resolveSofaResultsForPairs(dateIso, pairs = []) {
  if (!isEnabled() || !dateIso || !Array.isArray(pairs) || pairs.length === 0) return [];

  const timezone = process.env.FACTORY_TIMEZONE || "America/Bogota";
  const out = [];
  const seen = new Set();

  for (const pair of pairs.slice(0, 12)) {
    const home = String(pair.home || pair.team_a || "").trim();
    const away = String(pair.away || pair.team_b || "").trim();
    if (!home && !away) continue;

    const query = home || away;
    const cacheKey = `search:${query.toLowerCase()}`;
    let search = cacheGet(cacheKey);
    if (!search) {
      search = await sofaGet(`/api/v1/search/all?q=${encodeURIComponent(query)}`);
      if (search) cacheSet(cacheKey, search);
    }
    if (!search?.results?.length) continue;

    const teams = search.results
      .filter((r) => r.type === "team" && r.entity?.id && r.entity?.sport?.slug === "football")
      .slice(0, 4);

    for (const t of teams) {
      const tid = t.entity.id;
      const last = await sofaGet(`/api/v1/team/${tid}/events/last/0`);
      for (const ev of last?.events || []) {
        const row = mapEventToFixture(ev, timezone, dateIso);
        if (!row) continue;
        if (row.status !== "post" && row.status !== "in") continue;
        const k = `${row.homeTeam.toLowerCase()}|${row.awayTeam.toLowerCase()}`;
        if (seen.has(k)) continue;
        seen.add(k);
        out.push(row);
      }
    }
  }

  if (out.length) {
    logger.info(`Sofascore resolvePairs: ${out.length} para ${dateIso}`);
  }
  return out;
}

module.exports = {
  isEnabled,
  getSofaFootballFixturesForDate,
  resolveSofaResultsForPairs,
};
