const { clamp, formatDateInTimezone, normalizeMatchDate } = require("../utils/helpers");

const DEFAULT_PRIORITY_TERMS = [
  // LATAM primero (audiencia Winquina)
  "betplay",
  "dimayor",
  "liga betplay",
  "primera a",
  "colombia",
  "liga mx",
  "liga bbva",
  "argentina",
  "liga profesional",
  "brasileir",
  "serie a brazil",
  "libertadores",
  "sudamericana",
  "liga pro",
  "ecuador",
  "liga 1",
  "peru",
  "bolivia",
  "paraguay",
  "uruguay",
  "chile",
  "atletico nacional",
  "millonarios",
  "america de cali",
  "junior",
  "deportivo cali",
  "once caldas",
  "independiente medellin",
  "deportes tolima",
  // Top EU
  "champions",
  "premier",
  "la liga",
  "laliga",
  "uefa",
  "ucl",
  "serie a",
  "bundesliga",
  "ligue 1",
  "europa league",
  "mundial",
  "copa",
  // multi-sport
  "nba",
  "wnba",
  "ncaam",
  "euroleague",
  "atp",
  "wta",
  "grand slam",
  "roland garros",
  "wimbledon",
  "us open",
  "australian open",
  "nhl",
  "stanley cup",
  "mlb",
  "ufc",
  "bellator",
];

/** Ligas / copas de bajo valor editorial (llenan el cupo y parecen “basura”). */
const LOW_VALUE_LEAGUE_RE =
  /\b(fa cup|efl trophy|efl cup|carabao|vanarama|national league|non[- ]?league|amistoso|friendly|club friendly|u-?21|u-?19|u-?18|u-?17|youth|reserve|women'?s championship|premier league 2)\b/i;

function getPriorityTerms() {
  const raw = process.env.FACTORY_PRIORITY_TERMS;
  if (!raw) return DEFAULT_PRIORITY_TERMS;
  return raw
    .split(",")
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean);
}

function normalizePriorityText(value = "") {
  return String(value || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function buildText(fixture) {
  const path = String(fixture.espn_league_path || fixture.espnLeaguePath || "");
  return normalizePriorityText(
    `${fixture.league || ""} ${fixture.homeTeam || ""} ${fixture.awayTeam || ""} ${path}`,
  );
}

/** Clásicos / derbis LATAM que deben ganar cupo editorial sí o sí. */
const CLASICO_PAIRS = [
  ["america de cali", "deportivo cali"],
  ["millonarios", "santa fe"],
  ["atletico nacional", "independiente medellin"],
  ["boca juniors", "river plate"],
  ["independiente", "racing"],
  ["flamengo", "fluminense"],
  ["corinthians", "palmeiras"],
  ["sao paulo", "santos"],
  ["barcelona", "real madrid"],
];

function isClasicoPair(home, away) {
  const h = normalizePriorityText(home);
  const a = normalizePriorityText(away);
  if (!h || !a) return false;
  return CLASICO_PAIRS.some(
    ([x, y]) =>
      (h.includes(x) && a.includes(y)) || (h.includes(y) && a.includes(x)),
  );
}

function toHourNumber(hour = "00:00") {
  const [h, m] = String(hour).split(":");
  const hh = Number.parseInt(h || "0", 10);
  const mm = Number.parseInt(m || "0", 10);
  if (Number.isNaN(hh) || Number.isNaN(mm)) return 0;
  return hh * 60 + mm;
}

function nowMinutesInFactoryTz(timeZone = "America/Bogota") {
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const parts = formatter.formatToParts(new Date());
  const hh = Number.parseInt(parts.find((p) => p.type === "hour")?.value || "0", 10);
  const mm = Number.parseInt(parts.find((p) => p.type === "minute")?.value || "0", 10);
  if (Number.isNaN(hh) || Number.isNaN(mm)) return 0;
  return hh * 60 + mm;
}

function computePriorityScore(fixture, terms, calendarDayIso) {
  const text = buildText(fixture);
  let score = 0;
  for (const term of terms) {
    const t = normalizePriorityText(term);
    if (t && text.includes(t)) score += 22;
  }
  const league = String(fixture.league || "");
  const path = String(fixture.espn_league_path || fixture.espnLeaguePath || "").toLowerCase();
  // shortName mal guardado como liga (ej. "TOT @ LEE")
  if (/@/.test(league)) score -= 50;
  if (LOW_VALUE_LEAGUE_RE.test(league) || LOW_VALUE_LEAGUE_RE.test(text)) score -= 35;

  // Fuentes / rutas LATAM (no depender solo de source === espn_latam).
  if (fixture.source === "espn_latam" || path.startsWith("soccer/")) {
    if (path.includes("col.1") || /\b(betplay|dimayor|colombia)\b/.test(text)) score += 95;
    else if (path.includes("arg.1") || /\b(liga profesional|argentina)\b/.test(text)) score += 80;
    else if (/conmebol|libertadores|sudamericana|recopa/.test(path + " " + text)) score += 75;
    else if (
      /bra\.|mex\.|chi\.|ecu\.|per\.|uru\.|par\.|bol\.|ven\./.test(path) ||
      /\b(brasileir|liga mx|liga pro|chile|peru|uruguay|paraguay|bolivia|venezuela)\b/.test(text)
    ) {
      score += 60;
    } else if (fixture.source === "espn_latam") {
      score += 45;
    }
  }

  // Clausura/Apertura ESPN suele omitir "Colombia": si hay clubes CO conocidos, empujar.
  if (
    /\b(america de cali|deportivo cali|millonarios|atletico nacional|junior|once caldas|tolima|medellin|santa fe)\b/.test(
      text,
    )
  ) {
    score += 40;
  }

  if (isClasicoPair(fixture.homeTeam, fixture.awayTeam)) score += 55;

  // Castigo suave a ruido EU puro cuando hay señal LATAM en el mismo ciclo.
  if (
    /\b(premier|champions|bundesliga|serie a|ligue 1|la liga|laliga)\b/.test(text) &&
    !/\b(colombia|argentina|brasil|mexico|libertadores|sudamericana|betplay)\b/.test(text) &&
    !path.includes("col.") &&
    !path.includes("arg.") &&
    !path.includes("conmebol")
  ) {
    score -= 18;
  }

  const tz = process.env.FACTORY_TIMEZONE || "America/Bogota";
  const kickMin = toHourNumber(fixture.match_hour || "12:00");
  // Ventana útil CO (11:00–23:59). Castiga madrugada EU que llenaba el cupo.
  if (kickMin < 10 * 60) score -= 28;
  else if (kickMin >= 11 * 60 && kickMin <= 23 * 60 + 59) score += 14;

  if (
    calendarDayIso &&
    normalizeMatchDate(fixture.match_date, tz) === calendarDayIso &&
    fixture.status === "pre"
  ) {
    const nowMin = nowMinutesInFactoryTz(tz);
    let deltaMin = kickMin - nowMin;
    if (deltaMin >= 0 && deltaMin <= 240) {
      score += Math.round((240 - deltaMin) / 8);
    }
  }
  const isLive = fixture.status === "in";
  if (isLive) score += 20;
  const goals = (fixture.homeGoals || 0) + (fixture.awayGoals || 0);
  score += clamp(goals, 0, 6);
  const minute = fixture.minute || 0;
  if (minute > 0) score += clamp(Math.floor(minute / 10), 0, 8);
  return score;
}

function prioritizeFixtures(fixtures = [], calendarDayIso = null) {
  const terms = getPriorityTerms();
  const dayIso =
    calendarDayIso ||
    formatDateInTimezone(new Date(), process.env.FACTORY_TIMEZONE || "America/Bogota");
  return [...fixtures]
    .map((fixture) => ({
      ...fixture,
      priority_score: computePriorityScore(fixture, terms, dayIso),
    }))
    .sort((a, b) => b.priority_score - a.priority_score);
}

/** PRNG determinista por semilla (baraja estable entre reinicios del proceso). */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a += 0x6d2b79f5;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Baraja solo el tramo superior de la lista ya priorizada para que cada ciclo de fábrica
 * no procese siempre los mismos 6–10 partidos “top” (ej. mismo cruce europeo).
 */
function diversifyFixtures(fixtures, poolSize = 36, seed = 0) {
  if (!Array.isArray(fixtures) || fixtures.length === 0) {
    return fixtures;
  }
  const n = Math.min(Math.max(1, poolSize), fixtures.length);
  const pool = fixtures.slice(0, n);
  const tail = fixtures.slice(n);
  const rng = mulberry32((seed >>> 0) || 1);
  for (let i = pool.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = pool[i];
    pool[i] = pool[j];
    pool[j] = tmp;
  }
  return [...pool, ...tail];
}

module.exports = {
  prioritizeFixtures,
  diversifyFixtures,
};
