const axios = require("axios");
const logger = require("../utils/logger");
const { upsertFixtures, getFixturesByDateSport } = require("../models/fixtureModel");
const { getEventsByDay: getTheSportsDbEventsByDay } = require("./theSportsDbService");
const {
  formatDateInTimezone,
  formatHourInTimezone,
  isoDateToCompact,
  clamp,
} = require("../utils/helpers");

const SUPPORTED_SPORTS = [
  "football",
  "basketball",
  "tennis",
  "baseball",
  "mma",
  "hockey",
  "american_football",
  "esports",
];

const ESPN_PATH_BY_SPORT = {
  football: "soccer/all",
  basketball: "basketball/nba",
  tennis: "tennis/all",
  baseball: "baseball/mlb",
  mma: "mma/ufc",
  hockey: "hockey/nhl",
  american_football: "football/nfl",
  esports: "esports/league-of-legends",
};

/** Extra scoreboards for multi-sport coverage (merged after primary path). */
const ESPN_EXTRA_PATHS_BY_SPORT = {
  basketball: ["basketball/wnba", "basketball/mens-college-basketball"],
  tennis: ["tennis/atp", "tennis/wta"],
};

function getSupportedSports() {
  return SUPPORTED_SPORTS;
}

/** Deportes que ejecuta la fábrica. Siempre incluye tenis y NFL además de lo configurado. */
function getFactorySports() {
  const required = ["football", "basketball", "tennis", "hockey", "american_football"];
  const allowed = new Set(SUPPORTED_SPORTS);
  const raw = process.env.FACTORY_SPORTS;
  const parsed = raw
    ? raw
        .split(",")
        .map((s) => s.trim().toLowerCase().replace(/[\s-]+/g, "_"))
        .filter((s) => allowed.has(s))
    : [];
  const set = new Set(parsed.length > 0 ? parsed : required);
  for (const sport of required) set.add(sport);
  return [...set];
}

function validateSport(sport) {
  return SUPPORTED_SPORTS.includes(sport);
}

function getFactoryTimezone() {
  return process.env.FACTORY_TIMEZONE || "America/Bogota";
}

function parseCompetitors(event) {
  const competitors = event?.competitions?.[0]?.competitors || [];
  const home = competitors.find((c) => c.homeAway === "home") || competitors[0];
  const away = competitors.find((c) => c.homeAway === "away") || competitors[1];
  return {
    homeTeam: home?.team?.displayName || "Local",
    awayTeam: away?.team?.displayName || "Visitante",
    homeScore: Number.parseInt(home?.score || "0", 10) || 0,
    awayScore: Number.parseInt(away?.score || "0", 10) || 0,
  };
}

/** Convierte slug ESPN (ej. 2026-womens-international-friendly) a etiqueta legible. */
function humanizeEspnSeasonSlug(slugOrName = "") {
  const raw = String(slugOrName || "").trim();
  if (!raw) return "";
  if (/@/.test(raw)) return "";
  const lower = raw.toLowerCase().replace(/_/g, "-");
  const body = lower.replace(/^\d{4}-/, "");
  const known = [
    [/women'?s?-?international-?friendly|womens-international-friendly/, "Amistoso internacional femenino"],
    [/mens?-?international-?friendly|men-s-international-friendly/, "Amistoso internacional"],
    [/international-friendly|club-friendly|friendly/, "Amistoso"],
    [/fifa\.?worldq\.?caf|world-?cup-?qualifying.*caf|caf.*world/, "Eliminatorias Mundial (CAF)"],
    [/fifa\.?worldq|world-?cup-?qualifying/, "Eliminatorias Mundial"],
    [/caf\.?nations|africa.?cup|afcon/, "Copa África"],
    [/conmebol\.libertadores|libertadores/, "Copa Libertadores"],
    [/conmebol\.sudamericana|sudamericana/, "Copa Sudamericana"],
    [/col\.1|liga.?betplay|dimayor/, "Liga BetPlay"],
    [/mex\.1|liga.?mx/, "Liga MX"],
    [/arg\.1|liga.?profesional/, "Liga Profesional Argentina"],
    [/eng\.1|premier.?league/, "Premier League"],
    [/esp\.1|la.?liga/, "LaLiga"],
    [/ita\.1|serie.?a/, "Serie A"],
    [/ger\.1|bundesliga/, "Bundesliga"],
    [/uefa\.champions|champions.?league/, "Champions League"],
    [/uefa\.europa/, "Europa League"],
  ];
  for (const [re, label] of known) {
    if (re.test(body) || re.test(lower)) return label;
  }
  const pretty = body
    .replace(/-/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
  return pretty || "Fútbol";
}

function parseLeague(event) {
  const nameCandidates = [
    event?.competitions?.[0]?.league?.name,
    event?.league?.name,
    event?.season?.name,
  ];
  for (const candidate of nameCandidates) {
    const cleaned = String(candidate || "").trim();
    if (!cleaned || /@/.test(cleaned)) continue;
    // season.name a veces es el slug
    if (/^\d{4}-[a-z0-9.-]+$/i.test(cleaned) || /friendly|worldq|women/i.test(cleaned)) {
      return humanizeEspnSeasonSlug(cleaned);
    }
    return cleaned;
  }

  const slug =
    event?.season?.slug ||
    event?.competitions?.[0]?.league?.slug ||
    event?.league?.slug ||
    "";
  const fromSlug = humanizeEspnSeasonSlug(slug);
  if (fromSlug) return fromSlug;

  // Nunca usar shortName del partido (ej. "CON @ GAB").
  return "Fútbol";
}

function espnHeaders() {
  return {
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    Accept: "application/json, text/plain, */*",
    "Accept-Language": "es-CO,es;q=0.9,en;q=0.8",
    Referer: "https://www.espn.com/",
    Origin: "https://www.espn.com",
  };
}

/**
 * Anti-bloqueo ESPN. La liquidación (cron cada minuto) pedía el mismo scoreboard
 * varias veces por segundo (una vez por tabla/fecha/deporte) y ESPN bloqueó la IP
 * del VPS con 403 → sin fixtures → la fábrica dejó de generar pronósticos.
 * - Caché por URL (hoy/futuro: ESPN_CACHE_TTL_MS, default 90 s; días pasados: 15 min).
 * - Peticiones iguales en curso comparten la misma promesa.
 * - Tras un 403/429: pausa global ESPN_BLOCK_COOLDOWN_MS (default 10 min) sin llamar.
 */
const espnCache = new Map(); // url → { data, expires }
const espnInflight = new Map(); // url → Promise
let espnBlockedUntil = 0;
let espnBlockLoggedAt = 0;

function espnTtlFor(url) {
  const fresh = Number.parseInt(process.env.ESPN_CACHE_TTL_MS || "90000", 10) || 90000;
  const m = String(url).match(/dates=(\d{8})/);
  if (!m) return fresh;
  const today = isoDateToCompact(formatDateInTimezone(new Date(), getFactoryTimezone()));
  return m[1] < today ? 15 * 60 * 1000 : fresh;
}

function espnCooldownError() {
  const err = new Error(
    `ESPN en pausa por bloqueo (403/429) hasta ${new Date(espnBlockedUntil).toISOString()}`
  );
  err.code = "ESPN_COOLDOWN";
  err.response = { status: 403 };
  return err;
}

async function fetchEspnJsonUncached(url, timeout) {
  let lastError;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const { data } = await axios.get(url, { timeout, headers: espnHeaders() });
      return data;
    } catch (error) {
      lastError = error;
      const code = error?.code || error?.cause?.code;
      const status = error?.response?.status;
      /** DNS / red: no reintentar — degradar a TheSportsDB/caché. */
      if (code === "ENOTFOUND" || code === "EAI_AGAIN" || code === "ECONNREFUSED") {
        const host = (() => {
          try {
            return new URL(url).hostname;
          } catch {
            return "espn";
          }
        })();
        logger.warn(`ESPN no alcanzable (${host}, ${code}) — se usará respaldo si hay.`);
        throw error;
      }
      if (status === 403 || status === 429) {
        if (attempt === 1) {
          await new Promise((r) => setTimeout(r, 1500));
          continue;
        }
        const cooldown =
          Number.parseInt(process.env.ESPN_BLOCK_COOLDOWN_MS || `${10 * 60 * 1000}`, 10) || 600000;
        espnBlockedUntil = Date.now() + cooldown;
        logger.warn(`ESPN respondió ${status}: pausa de ${Math.round(cooldown / 60000)} min sin llamadas.`);
        throw error;
      }
      throw error;
    }
  }
  throw lastError;
}

async function fetchEspnJson(url, timeout = 15000) {
  const now = Date.now();
  const hit = espnCache.get(url);
  if (hit && hit.expires > now) return hit.data;

  if (now < espnBlockedUntil) {
    // Mejor un dato algo viejo que nada mientras dura la pausa.
    if (hit) return hit.data;
    if (now - espnBlockLoggedAt > 60000) {
      espnBlockLoggedAt = now;
      logger.warn(espnCooldownError().message);
    }
    throw espnCooldownError();
  }

  if (espnInflight.has(url)) return espnInflight.get(url);
  const p = fetchEspnJsonUncached(url, timeout)
    .then((data) => {
      espnCache.set(url, { data, expires: Date.now() + espnTtlFor(url) });
      if (espnCache.size > 500) {
        for (const [k, v] of espnCache) if (v.expires <= Date.now()) espnCache.delete(k);
      }
      return data;
    })
    .finally(() => espnInflight.delete(url));
  espnInflight.set(url, p);
  return p;
}

async function fetchEspnScoreboardRaw(sport = "football", dateIso = null) {
  const path = ESPN_PATH_BY_SPORT[sport] || ESPN_PATH_BY_SPORT.football;
  const timezone = getFactoryTimezone();
  const effectiveDateIso = dateIso || formatDateInTimezone(new Date(), timezone);
  const dateCompact = isoDateToCompact(effectiveDateIso);
  const url = `https://site.api.espn.com/apis/site/v2/sports/${path}/scoreboard?dates=${dateCompact}`;
  const data = await fetchEspnJson(url, 15000);
  const primary = Array.isArray(data?.events) ? data.events : [];
  const extras = ESPN_EXTRA_PATHS_BY_SPORT[sport] || [];
  if (extras.length === 0) return primary;

  const seen = new Set(primary.map((e) => String(e?.id || "")));
  const merged = [...primary];
  for (const extraPath of extras) {
    try {
      const extraUrl = `https://site.api.espn.com/apis/site/v2/sports/${extraPath}/scoreboard?dates=${dateCompact}`;
      const extraData = await fetchEspnJson(extraUrl, 12000);
      for (const event of extraData?.events || []) {
        const id = String(event?.id || "");
        if (id && seen.has(id)) continue;
        if (id) seen.add(id);
        merged.push(event);
      }
      await new Promise((r) => setTimeout(r, 100));
    } catch (error) {
      logger.warn(`ESPN extra (${extraPath}): ${error.message || String(error)}`);
    }
  }
  return merged;
}

function normalizeMinuteBySport(statusShort = "", sport = "football") {
  const numeric = Number.parseInt(String(statusShort).replace(/[^\d]/g, ""), 10) || 0;
  if (sport === "basketball") {
    return clamp(numeric * 10, 0, 48);
  }
  if (sport === "baseball") {
    return clamp(numeric * 10, 0, 90);
  }
  return clamp(numeric, 0, 130);
}

/** Convierte eventos JSON del scoreboard ESPN (fútbol) en filas normalizadas del pipeline. */
function mapEspnEventsToFootballFixtures(events, effectiveDateIso, sport = "football") {
  const timezone = getFactoryTimezone();
  return events
    .map((event) => {
      const teams = parseCompetitors(event);
      const eventDate = new Date(event.date);
      const statusType = event?.status?.type?.state || "pre";
      const statusShort = event?.status?.type?.shortDetail || "";
      return {
        eventId: event.id,
        sport,
        league: parseLeague(event),
        match_date: formatDateInTimezone(eventDate, timezone),
        match_hour: formatHourInTimezone(eventDate, timezone),
        homeTeam: teams.homeTeam,
        awayTeam: teams.awayTeam,
        homeGoals: teams.homeScore,
        awayGoals: teams.awayScore,
        status: statusType,
        minute: normalizeMinuteBySport(statusShort, sport),
      };
    })
    .filter((row) => row.match_date === effectiveDateIso);
}

/** Slugs ESPN `soccer/{liga}` con partidos LATAM (no usar solo soccer/all + filtro texto). */
const DEFAULT_LATAM_ESPN_SOCCER_PATHS = [
  "soccer/col.1",
  "soccer/arg.1",
  "soccer/ecu.1",
  "soccer/per.1",
  "soccer/bra.1",
  "soccer/bra.2",
  "soccer/mex.1",
  "soccer/chi.1",
  "soccer/uru.1",
  "soccer/par.1",
  "soccer/bol.1",
  "soccer/ven.1",
  "soccer/conmebol.libertadores",
  "soccer/conmebol.sudamericana",
  "soccer/conmebol.recopa",
];

function getLatamEspnSoccerPaths() {
  const raw = process.env.FACTORY_LATAM_ESPN_PATHS;
  if (raw && String(raw).trim()) {
    return String(raw)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return DEFAULT_LATAM_ESPN_SOCCER_PATHS;
}

async function fetchEspnSoccerLeagueScoreboardEvents(leagueFullPath, effectiveDateIso) {
  const dateCompact = isoDateToCompact(effectiveDateIso);
  const url = `https://site.api.espn.com/apis/site/v2/sports/${leagueFullPath}/scoreboard?dates=${dateCompact}`;
  const data = await fetchEspnJson(url, 12000);
  return Array.isArray(data?.events) ? data.events : [];
}

function addUniqueFixtures(merged, seenPair, rows, extra = {}) {
  for (const row of rows || []) {
    const k = `${String(row.homeTeam).toLowerCase()}|${String(row.awayTeam).toLowerCase()}`;
    if (seenPair.has(k)) continue;
    seenPair.add(k);
    merged.push({ ...row, ...extra });
  }
}

/**
 * Partidos del día para fábrica LATAM: une scoreboards por liga ESPN + TSDB filtrado.
 * Evita depender de `soccer/all`, donde los cruces europeos suelen comerse el cupo y el filtro por texto deja 0 filas.
 */
async function getTodayFootballFixturesLatam(dateIso = null) {
  const timezone = getFactoryTimezone();
  const effectiveDateIso = dateIso || formatDateInTimezone(new Date(), timezone);
  const paths = getLatamEspnSoccerPaths();
  const seenPair = new Set();
  const merged = [];
  let espnOk = 0;
  let espnFail = 0;

  // Secuencial: 15 peticiones en paralelo a ESPN suelen devolver 403.
  for (const leaguePath of paths) {
    try {
      const events = await fetchEspnSoccerLeagueScoreboardEvents(leaguePath, effectiveDateIso);
      const rows = mapEspnEventsToFootballFixtures(events, effectiveDateIso);
      const before = merged.length;
      addUniqueFixtures(merged, seenPair, rows, { source: "espn_latam", espn_league_path: leaguePath });
      if (merged.length > before) espnOk += 1;
    } catch (error) {
      espnFail += 1;
      logger.warn(`ESPN LATAM (${leaguePath}): ${error.message || String(error)}`);
    }
    await new Promise((r) => setTimeout(r, 120));
  }

  if (espnOk === 0) {
    try {
      const allEvents = await fetchEspnScoreboardRaw("football", effectiveDateIso);
      const rows = mapEspnEventsToFootballFixtures(allEvents, effectiveDateIso);
      const before = merged.length;
      addUniqueFixtures(merged, seenPair, rows, { source: "espn_soccer_all" });
      if (merged.length > before) {
        logger.info(`LATAM: fallback soccer/all → +${merged.length - before} fixtures (${effectiveDateIso})`);
      }
    } catch (error) {
      logger.warn(`ESPN soccer/all fallback: ${error.message}`);
    }
  }

  try {
    if (process.env.THESPORTSDB_DISABLED !== "true") {
      const { filterFootballFixturesLatam } = require("../utils/latamFixtures");
      const tsdb = await getTheSportsDbEventsByDay("football", effectiveDateIso, timezone);
      const latamTsdb =
        espnOk === 0 && tsdb.length > 0 ? tsdb : filterFootballFixturesLatam(tsdb);
      let tsdbAdded = 0;
      for (const row of latamTsdb) {
        const k = `${String(row.homeTeam).toLowerCase()}|${String(row.awayTeam).toLowerCase()}`;
        if (seenPair.has(k)) continue;
        seenPair.add(k);
        merged.push(row);
        tsdbAdded += 1;
      }
      if (tsdbAdded > 0) {
        logger.info(`LATAM: +${tsdbAdded} partidos extra desde TheSportsDB (${effectiveDateIso})`);
      }
    }
  } catch (error) {
    logger.warn(`TheSportsDB merge LATAM: ${error.message}`);
  }

  try {
    const { isConfigured, getSoccersFootballFixturesForDate } = require("./soccersApiService");
    if (isConfigured()) {
      const soc = await getSoccersFootballFixturesForDate(effectiveDateIso);
      let added = 0;
      for (const row of soc) {
        const k = `${String(row.homeTeam).toLowerCase()}|${String(row.awayTeam).toLowerCase()}`;
        if (seenPair.has(k)) continue;
        seenPair.add(k);
        merged.push(row);
        added += 1;
      }
      if (added > 0) {
        logger.info(`LATAM: +${added} fixtures desde SoccersAPI (${effectiveDateIso})`);
      }
    }
  } catch (error) {
    logger.warn(`SoccersAPI merge LATAM: ${error.message}`);
  }

  if (merged.length > 0) {
    try {
      await upsertFixtures(
        merged.map((row) => ({
          ...row,
          source: row.source || "espn_latam",
          source_event_id: row.eventId,
          raw_payload: null,
        }))
      );
    } catch (error) {
      logger.warn(`No se pudo guardar caché fixtures LATAM: ${error.message}`);
    }
    logger.info(`LATAM: ${merged.length} fixtures para ${effectiveDateIso} (ESPN ${paths.length} rutas de liga)`);
    return merged;
  }

  try {
    const cached = await getFixturesByDateSport(effectiveDateIso, "football");
    const { filterFootballFixturesLatam } = require("../utils/latamFixtures");
    const mapped = cached.map((row) => ({
      eventId: row.source_event_id,
      sport: row.sport,
      league: row.league,
      match_date: row.match_date,
      match_hour: row.match_hour,
      homeTeam: row.team_a,
      awayTeam: row.team_b,
      homeGoals: row.home_goals,
      awayGoals: row.away_goals,
      status: row.status,
      minute: row.minute,
    }));
    const latam = filterFootballFixturesLatam(mapped);
    const fallback = latam.length > 0 ? latam : mapped;
    logger.warn(
      `LATAM: ESPN devolvió 0 para ${effectiveDateIso}; caché → ${fallback.length} fixtures (latam=${latam.length})`
    );
    return fallback;
  } catch (error) {
    logger.warn(`LATAM sin datos (${effectiveDateIso}): ${error.message}`);
    return [];
  }
}

async function getTodayFixturesBySport(sport = "football", dateIso = null) {
  const timezone = getFactoryTimezone();
  const effectiveDateIso = dateIso || formatDateInTimezone(new Date(), timezone);
  let events = [];
  try {
    events = await fetchEspnScoreboardRaw(sport, effectiveDateIso);
  } catch (error) {
    logger.warn(`Fuente ESPN no disponible (${sport}): ${error.message}`);
  }

  const fixturesFromSource = mapEspnEventsToFootballFixtures(events, effectiveDateIso, sport);

  /** Respaldo: TheSportsDB para días en los que ESPN no devuelve nada (típico de ligas Latam). */
  let merged = [...fixturesFromSource];
  try {
    if (process.env.THESPORTSDB_DISABLED !== "true") {
      const tsdb = await getTheSportsDbEventsByDay(sport, effectiveDateIso, timezone);
      if (tsdb.length > 0) {
        const seen = new Set(
          merged.map((r) => `${r.homeTeam.toLowerCase()}|${r.awayTeam.toLowerCase()}`)
        );
        for (const row of tsdb) {
          const k = `${row.homeTeam.toLowerCase()}|${row.awayTeam.toLowerCase()}`;
          if (!seen.has(k)) {
            merged.push(row);
            seen.add(k);
          }
        }
        if (fixturesFromSource.length === 0) {
          logger.info(`TheSportsDB cubrió ${tsdb.length} fixtures (${sport}, ${effectiveDateIso}) — ESPN no devolvió eventos.`);
        } else if (tsdb.length > 0) {
          logger.info(`TheSportsDB añadió ${merged.length - fixturesFromSource.length} fixtures extra (${sport}, ${effectiveDateIso}).`);
        }
      }
    }
  } catch (error) {
    logger.warn(`TheSportsDB respaldo falló (${sport}): ${error.message}`);
  }

  /** Fútbol: anteponer LATAM (BetPlay, Liga MX, Arg, etc.) para que no lo coma soccer/all EU. */
  if (sport === "football" && process.env.FACTORY_MERGE_LATAM_INTO_GLOBAL !== "false") {
    try {
      const latam = await getTodayFootballFixturesLatam(effectiveDateIso);
      if (latam.length > 0) {
        const seen = new Set();
        const combined = [];
        for (const row of [...latam, ...merged]) {
          const k = `${String(row.homeTeam).toLowerCase()}|${String(row.awayTeam).toLowerCase()}`;
          if (seen.has(k)) continue;
          seen.add(k);
          combined.push(row);
        }
        logger.info(
          `Football merge LATAM+global: latam=${latam.length} total=${combined.length} (${effectiveDateIso})`
        );
        merged = combined;
      }
    } catch (error) {
      logger.warn(`Merge LATAM en global falló: ${error.message}`);
    }
  }

  if (merged.length > 0) {
    try {
      await upsertFixtures(
        merged.map((row) => ({
          ...row,
          source: row.source || "espn",
          source_event_id: row.eventId,
          raw_payload: null,
        }))
      );
    } catch (error) {
      logger.warn(`No se pudo guardar caché de fixtures (${sport}): ${error.message}`);
    }
    return merged;
  }

  try {
    const cached = await getFixturesByDateSport(effectiveDateIso, sport);
    return cached.map((row) => ({
      eventId: row.source_event_id,
      sport: row.sport,
      league: row.league,
      match_date: row.match_date,
      match_hour: row.match_hour,
      homeTeam: row.team_a,
      awayTeam: row.team_b,
      homeGoals: row.home_goals,
      awayGoals: row.away_goals,
      status: row.status,
      minute: row.minute,
    }));
  } catch (error) {
    logger.warn(`No se pudo usar caché de fixtures (${sport}): ${error.message}`);
    return [];
  }
}

/**
 * Resultados en vivo/finalizados del scoreboard ESPN para liquidación.
 * No filtra LATAM: amistosos/mundiales también deben poder cerrar picks.
 */
async function getScoreboardResultsForDate(sport = "football", dateIso = null) {
  const timezone = getFactoryTimezone();
  const effectiveDateIso = dateIso || formatDateInTimezone(new Date(), timezone);
  let events = [];
  try {
    events = await fetchEspnScoreboardRaw(sport, effectiveDateIso);
  } catch (error) {
    logger.warn(`ESPN scoreboard settle (${sport}, ${effectiveDateIso}): ${error.message}`);
    return [];
  }
  const rows = mapEspnEventsToFootballFixtures(events, effectiveDateIso, sport)
    .filter((row) => {
      const st = String(row.status || "").toLowerCase();
      if (st === "post" || st === "in") return true;
      return (row.homeGoals || 0) + (row.awayGoals || 0) > 0;
    })
    .map((row) => ({ ...row, source: row.source || "espn_scoreboard" }));

  if (rows.length) {
    try {
      await upsertFixtures(
        rows.map((r) => ({
          ...r,
          source: "espn",
          eventId: r.eventId || `${r.homeTeam}-${r.awayTeam}-${r.match_date}`,
        })),
      );
    } catch (error) {
      // MatuDB a veces no hace UPSERT real; el marcador ya vive en memoria para settle.
      if (!/duplicate|already exists/i.test(String(error.message || ""))) {
        logger.warn(`ESPN settle cache upsert: ${error.message}`);
      }
    }
  }
  return rows;
}

async function getLiveMatchesBySport(sport = "football") {
  let events = [];
  try {
    events = await fetchEspnScoreboardRaw(sport, null);
  } catch (error) {
    logger.warn(`Live ESPN omitido (${sport}): ${error.message}`);
    return [];
  }
  const liveRows = events
    .map((event) => {
      const teams = parseCompetitors(event);
      const statusType = event?.status?.type?.state || "pre";
      const statusShort = event?.status?.type?.shortDetail || "";
      return {
        sport,
        eventId: event.id || null,
        league: parseLeague(event),
        homeTeam: teams.homeTeam,
        awayTeam: teams.awayTeam,
        minute: normalizeMinuteBySport(statusShort, sport),
        homeGoals: teams.homeScore,
        awayGoals: teams.awayScore,
        status: statusType,
        status_short: statusShort,
      };
    })
    .filter((row) => {
      if (row.status !== "in") {
        return false;
      }
      /** Evita “en vivo” fantasma: partido marcado in pero sin tiempo ni marcador ni detalle útil. */
      if (sport === "football") {
        const min = row.minute || 0;
        const scored = (row.homeGoals || 0) + (row.awayGoals || 0) > 0;
        if (min >= 1 || scored) {
          return true;
        }
        return /\d/.test(String(row.status_short || ""));
      }
      return true;
    });

  return liveRows;
}

module.exports = {
  getSupportedSports,
  getFactorySports,
  validateSport,
  getFactoryTimezone,
  getTodayFixturesBySport,
  getTodayFootballFixturesLatam,
  getLiveMatchesBySport,
  getScoreboardResultsForDate,
};
