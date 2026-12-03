const { estimateOddsFromConfidence } = require("./oddsService");
const { clamp } = require("../utils/helpers");
const { resolveTeamLogoUrl } = require("./futboolLogoService");
const { getMaxPicksPerMatch, marketFamily } = require("../utils/pickVolume");

const MARKET_TEMPLATES = {
  football: {
    free: [
      { market: "Más de 1.5 goles", baseConfidence: 64, rationale: "Tendencia conservadora para jornada activa." },
      { market: "Ambos equipos marcan: SI", baseConfidence: 62, rationale: "Cruce con perfiles ofensivos equilibrados." },
      { market: "Doble oportunidad 1X", baseConfidence: 65, rationale: "Cobertura de riesgo sobre localía." },
      { market: "Menos de 3.5 goles", baseConfidence: 63, rationale: "Perfil de partido más táctico." },
      { market: "Más de 2.5 goles", baseConfidence: 61, rationale: "Partido con potencial de intercambio." },
    ],
    vip: [
      { market: "Hándicap asiático local -0.25", baseConfidence: 74, rationale: "Ventaja local con gestión de empate parcial." },
      { market: "Ambos equipos marcan + Más de 2.5", baseConfidence: 72, rationale: "Escenario de alta producción ofensiva." },
      { market: "Total córners: Más de 8.5", baseConfidence: 71, rationale: "Ritmo alto y amplitud por bandas." },
      { market: "Tarjetas: Más de 3.5", baseConfidence: 71, rationale: "Contexto competitivo y fricción esperada." },
      { market: "Victoria local — mercado 1X2", baseConfidence: 73, rationale: "Selección principal con valor sobre la cuota implícita." },
    ],
  },
  basketball: {
    free: [
      { market: "Más de 208.5 puntos", baseConfidence: 66, rationale: "Total por debajo del ritmo medio, más fácil de superar." },
      { market: "Local +4.5 handicap", baseConfidence: 64, rationale: "Cobertura contra cierre apretado." },
      { market: "Visitante +6.5 handicap", baseConfidence: 63, rationale: "Margen amplio, sin perseguir el favorito." },
    ],
    vip: [
      { market: "Más de 212.5 puntos", baseConfidence: 72, rationale: "Total medio-bajo: ritmo alto sin la línea de 220." },
      { market: "1Q más de 36.5 puntos", baseConfidence: 71, rationale: "Primer cuarto con un margen corto y seguro." },
      { market: "Local -2.5 handicap", baseConfidence: 73, rationale: "Hándicap corto, no una paliza." },
    ],
  },
  baseball: {
    free: [
      { market: "Más de 6.5 carreras", baseConfidence: 62, rationale: "Bullpen con riesgo de concesión." },
      { market: "Menos de 9.5 carreras", baseConfidence: 61, rationale: "Duelo con control de pitcheo." },
      { market: "Run line +1.5 visitante", baseConfidence: 63, rationale: "Juego proyectado cerrado." },
    ],
    vip: [
      { market: "Run line -1.5 local", baseConfidence: 73, rationale: "Ventaja clara en abridor y lineup." },
      { market: "Más de 7.5 carreras", baseConfidence: 71, rationale: "Contexto favorable al bateo." },
      { market: "Primeras 5 entradas: local gana", baseConfidence: 72, rationale: "Edge temprano del abridor local." },
    ],
  },
  tennis: {
    free: [
      { market: "Ganador del partido: favorito", baseConfidence: 66, rationale: "Mercado básico: quién pasa, sin marcar sets." },
      { market: "Más de 19.5 games", baseConfidence: 64, rationale: "Total corto, se cumple en partidos normales." },
    ],
    vip: [
      { market: "Ganador del partido", baseConfidence: 74, rationale: "Lectura de forma, sin exigir 2-0." },
      { market: "Más de 20.5 games", baseConfidence: 71, rationale: "Un game por encima del mínimo seguro." },
    ],
  },
  mma: {
    free: [
      { market: "Más de 1.5 rounds", baseConfidence: 61, rationale: "Combate con perfil táctico inicial." },
      { market: "La pelea llega a decisión: NO", baseConfidence: 62, rationale: "Estilo de finalización elevado." },
    ],
    vip: [
      { market: "Método de victoria: KO/TKO", baseConfidence: 72, rationale: "Matchup favorable de striking." },
      { market: "Victoria del favorito", baseConfidence: 74, rationale: "Ventaja integral en estadísticas clave." },
    ],
  },
  hockey: {
    free: [
      { market: "Más de 4.5 goles", baseConfidence: 66, rationale: "Total bajo del partido: se cubre sin exigir una goleada." },
      { market: "Doble oportunidad local", baseConfidence: 64, rationale: "Factor local en matchups cerrados." },
    ],
    vip: [
      { market: "Más de 4.5 goles", baseConfidence: 72, rationale: "Misma línea segura; el valor está en el partido, no en 6.5." },
      { market: "Ganador del partido: local", baseConfidence: 73, rationale: "Moneyline, sin pedir dos goles de margen." },
    ],
  },
  american_football: {
    free: [
      { market: "Más de 41.5 puntos", baseConfidence: 65, rationale: "Total NFL por debajo de la media, sin perseguir 48." },
      { market: "Ganador del partido: favorito", baseConfidence: 64, rationale: "Moneyline del favorito, sin hándicap largo." },
    ],
    vip: [
      { market: "Más de 43.5 puntos", baseConfidence: 72, rationale: "Un escalón sobre el total seguro, todavía bajo la media." },
      { market: "Local -3.5 handicap", baseConfidence: 71, rationale: "Hándicap corto de campo, no una paliza." },
    ],
  },
};

function hashString(value = "") {
  let hash = 0;
  const str = String(value);
  for (let i = 0; i < str.length; i += 1) {
    hash = (hash << 5) - hash + str.charCodeAt(i);
    hash |= 0;
  }
  return Math.abs(hash);
}

function pickTemplateByFixture(fixture, tier, slot = 0) {
  const sportTemplates = MARKET_TEMPLATES[fixture.sport] || MARKET_TEMPLATES.football;
  const pool = sportTemplates[tier] || sportTemplates.free;
  const seed = `${fixture.homeTeam}|${fixture.awayTeam}|${tier}|${fixture.match_date || ""}`;
  const start = hashString(seed) % pool.length;
  if (slot <= 0) return pool[start];
  const firstFam = marketFamily(pool[start].market);
  for (let i = 1; i < pool.length; i += 1) {
    const cand = pool[(start + i) % pool.length];
    if (marketFamily(cand.market) !== firstFam) return cand;
  }
  return pool[(start + slot) % pool.length];
}

function parseTeams(matchText = "", league = "") {
  const normalized = String(matchText).replace(" vs ", " - ");
  const [home, away] = normalized.split(" - ").map((s) => s?.trim());
  const homeName = home || "Equipo local";
  const awayName = away || "Equipo visitante";
  return {
    homeTeam: { name: homeName, logo: resolveTeamLogoUrl(homeName, league) },
    awayTeam: { name: awayName, logo: resolveTeamLogoUrl(awayName, league) },
  };
}

function parseConfidence(probability = "") {
  const numeric = Number.parseInt(String(probability).replace(/[^\d]/g, ""), 10);
  if (Number.isNaN(numeric)) {
    return 60;
  }
  return clamp(numeric, 45, 90);
}

function toPredictionRecord(scrapedRow, sport = "football") {
  const league = scrapedRow.league || "Auto League";
  const teams = parseTeams(scrapedRow.match, league);
  const confidence = parseConfidence(scrapedRow.probability);
  const date = scrapedRow.match_date || new Date().toISOString().slice(0, 10);
  const hours = scrapedRow.match_hour || "00:00";

  return {
    sport,
    league,
    ...teams,
    prediction: scrapedRow.prediction || "Doble oportunidad 1X",
    confidence,
    odds: estimateOddsFromConfidence(confidence),
    score_prediction: scrapedRow.score || "1-0",
    date,
    hours,
    state: "pendiente",
    source: scrapedRow.source,
    source_url: scrapedRow.source_url,
  };
}

function generatePredictions(scrapedRows = [], sport = "football") {
  return scrapedRows.map((row) => toPredictionRecord(row, sport));
}

function normalizePredictionLabel(label = "") {
  return String(label).trim().toLowerCase();
}

function ensureVipPredictionDiff(basePrediction = "") {
  const normalized = normalizePredictionLabel(basePrediction);
  if (
    normalized.includes("gana") ||
    normalized.includes("1x2") ||
    normalized.includes("victoria")
  ) {
    return "Ambos equipos marcan: SI";
  }
  if (normalized.includes("over 2.5")) {
    return "Over 1.5 goles";
  }
  if (normalized.includes("under")) {
    return "Menos de 3.5 goles";
  }
  return "Doble oportunidad X2";
}

function buildRationale(row, tier = "free") {
  const source = row.source || "multi-fuente";
  if (tier === "vip") {
    return `VIP: consenso + contexto de riesgo (${source}), mayor filtro de calidad en el tip.`;
  }
  return `FREE: tip informativo por consenso estadístico (${source}) para la jornada.`;
}

function splitFreeAndVipPredictions(
  scrapedRows = [],
  sport = "football",
  limits = { free: 10, vip: 10 }
) {
  const base = generatePredictions(scrapedRows, sport);
  const seenMatches = new Set();
  const free = [];
  const vip = [];

  for (const row of base) {
    const matchKey = `${row.homeTeam?.name || "home"}::${row.awayTeam?.name || "away"}::${row.date}`;
    if (free.length < limits.free && !seenMatches.has(matchKey)) {
      free.push({
        ...row,
        confidence: clamp(row.confidence, 58, 80),
        probability: clamp(row.confidence + 5, 55, 86),
        rationale_short: buildRationale(row, "free"),
      });
      seenMatches.add(matchKey);
      continue;
    }

    if (vip.length < limits.vip) {
      const boosted = clamp(row.confidence + 10, 68, 93);
      vip.push({
        ...row,
        prediction: ensureVipPredictionDiff(row.prediction),
        confidence: boosted,
        probability: clamp(boosted + 3, 60, 95),
        odds: estimateOddsFromConfidence(boosted),
        rationale_short: buildRationale(row, "vip"),
      });
    }

    if (free.length >= limits.free && vip.length >= limits.vip) {
      break;
    }
  }

  return { free, vip };
}

function buildTierPredictionsFromScraped(
  scrapedRows = [],
  sport = "football",
  tier = "free",
  limit = 10
) {
  const base = generatePredictions(scrapedRows, sport);
  const out = [];
  const seen = new Set();

  for (const row of base) {
    const key = `${row.homeTeam?.name || "home"}::${row.awayTeam?.name || "away"}::${row.date}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);

    if (tier === "vip") {
      const boosted = clamp(row.confidence + 10, 68, 93);
      out.push({
        ...row,
        prediction: ensureVipPredictionDiff(row.prediction),
        confidence: boosted,
        probability: clamp(boosted + 3, 60, 95),
        odds: estimateOddsFromConfidence(boosted),
        rationale_short: buildRationale(row, "vip"),
      });
    } else {
      out.push({
        ...row,
        confidence: clamp(row.confidence, 58, 80),
        probability: clamp(row.confidence + 5, 55, 86),
        rationale_short: buildRationale(row, "free"),
      });
    }

    if (out.length >= limit) {
      break;
    }
  }

  return out;
}

function buildPredictionFromFixture(fixture, tier = "free", slot = 0) {
  const market = pickTemplateByFixture(fixture, tier, slot);
  const bias = (fixture.homeGoals || 0) - (fixture.awayGoals || 0);
  const variation = (hashString(fixture.eventId || `${fixture.homeTeam}-${fixture.awayTeam}`) % 7) - 3;
  const confidence = clamp(
    market.baseConfidence + bias * 2 + variation,
    tier === "vip" ? 70 : 60,
    tier === "vip" ? 91 : 79
  );
  const oddsShift = tier === "vip" ? -0.06 : 0.08;
  const odds = clamp(
    Number((estimateOddsFromConfidence(confidence) + oddsShift).toFixed(2)),
    1.2,
    4.5
  );

  return {
    sport: fixture.sport,
    league: fixture.league,
    homeTeam: {
      name: fixture.homeTeam,
      logo: resolveTeamLogoUrl(fixture.homeTeam, fixture.league),
    },
    awayTeam: {
      name: fixture.awayTeam,
      logo: resolveTeamLogoUrl(fixture.awayTeam, fixture.league),
    },
    prediction: market.market,
    confidence,
    probability: clamp(confidence + (tier === "vip" ? 3 : 5), 50, 96),
    odds,
    score_prediction: "N/A",
    date: fixture.match_date,
    hours: fixture.match_hour,
    state: "pendiente",
    source: "ESPN",
    rationale_short:
      tier === "vip"
        ? `VIP: ${market.rationale}`
        : `FREE: ${market.rationale}`,
  };
}

function buildPredictionsFromFixtures(fixtures = [], limits = { free: 10, vip: 10 }) {
  const free = [];
  const vip = [];
  const seen = new Set();

  for (const fixture of fixtures) {
    const key = `${fixture.homeTeam}|${fixture.awayTeam}|${fixture.match_date}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);

    const maxPerMatch = getMaxPicksPerMatch();
    const freeMarketsPerMatch = Math.min(
      maxPerMatch,
      Math.max(1, Number.parseInt(process.env.FACTORY_RULE_MARKETS_PER_MATCH || "1", 10) || 1)
    );
    const vipMarketsPerMatch = Math.min(maxPerMatch, freeMarketsPerMatch);
    for (let i = 0; i < freeMarketsPerMatch && free.length < limits.free; i += 1) {
      free.push(buildPredictionFromFixture(fixture, "free", i));
    }
    for (let i = 0; i < vipMarketsPerMatch && vip.length < limits.vip; i += 1) {
      vip.push(buildPredictionFromFixture(fixture, "vip", i));
    }
    if (free.length >= limits.free && vip.length >= limits.vip) {
      break;
    }
  }

  return { free, vip };
}

function generateLiveSuggestion(match) {
  const sport = String(match.sport || "football").toLowerCase();
  const total = (match.homeGoals || 0) + (match.awayGoals || 0);
  const diff = Math.abs((match.homeGoals || 0) - (match.awayGoals || 0));
  const minute = match.minute || 0;
  const hg = match.homeGoals || 0;
  const ag = match.awayGoals || 0;
  const base = {
    sport,
    league: match.league || "Live League",
    home_team_name: match.homeTeam,
    away_team_name: match.awayTeam,
    minute,
    home_goals: hg,
    away_goals: ag,
  };

  if (minute < 20) return null;
  if (minute === 0 && total === 0) return null;

  if (sport === "football" || sport === "soccer") {
    // Favorito aparente abajo tarde — next goal (solo tramo claro)
    if (minute >= 65 && minute <= 85 && diff === 1 && total <= 3) {
      const trailing = hg < ag ? match.homeTeam : match.awayTeam;
      return {
        ...base,
        prediction: `Siguiente gol: ${trailing}`,
        confidence: 66,
        odds: 1.85,
        analysis: `Marcador ${hg}-${ag} al ${minute}'. Remonte selectivo del que va abajo; no over ciego.`,
      };
    }

    // BTTS solo si va 1-0 / 0-1 en tramo medio
    if (minute >= 55 && minute <= 78 && total === 1 && diff === 1) {
      return {
        ...base,
        prediction: "Ambos equipos marcan: SI",
        confidence: 65,
        odds: 1.72,
        analysis: `Va ${hg}-${ag}. El que pierde busca el empate; BTTS con más lógica que overs agresivos.`,
      };
    }

    // Ritmo alto temprano → over 2.5 solo si aún no se cumplió
    if (minute >= 30 && minute <= 58 && total === 2 && diff <= 2) {
      return {
        ...base,
        prediction: "Más de 2.5 goles",
        confidence: 67,
        odds: 1.68,
        analysis: `Ritmo alto (2 goles antes del ${minute}'). Over 2.5 coherente; se cierra al 3er gol.`,
      };
    }

    // Nunca tips de corners/tarjetas ni overs ya cumplidos / absurdos (7.5 etc.)
    return null;
  }

  if (sport === "basketball") {
    if (minute >= 28 && total >= 110 && diff <= 12) {
      return {
        ...base,
        prediction: "Ritmo alto: más puntos del total en vivo",
        confidence: 62,
        odds: 1.7,
        analysis: `Marcador ${hg}-${ag} con margen corto.`,
      };
    }
    return null;
  }

  return null;
}

module.exports = {
  generatePredictions,
  splitFreeAndVipPredictions,
  buildTierPredictionsFromScraped,
  buildPredictionsFromFixtures,
  generateLiveSuggestion,
};
