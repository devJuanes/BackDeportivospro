/**
 * Baja líneas demasiado altas en baloncesto, hockey, tenis y fútbol americano.
 * Fútbol no se toca. El ajuste es corto: 2–3 puntos/goles, con un techo
 * para que un total disparado no se publique igual de arriesgado.
 */

function canonSport(sport = "") {
  const s = String(sport || "")
    .toLowerCase()
    .trim()
    .replace(/[\s-]+/g, "_");
  if (s === "soccer") return "football";
  if (s === "nfl" || s === "americanfootball") return "american_football";
  if (s === "icehockey" || s === "ice_hockey") return "hockey";
  return s;
}

function sportSafetyNote(sport = "") {
  const s = canonSport(sport);
  if (s === "basketball") {
    return "SEGURO: total de partido entre 208.5 y 217.5. Si el ritmo sugiere 220 o más, baja 3 puntos y no pases de 217.5. Props de jugador: 3 puntos por debajo, nunca más de 22.5. Hándicap favorito máximo -4.5.";
  }
  if (s === "hockey") {
    return "SEGURO: total por defecto Más de 4.5 goles. PROHIBIDO Más de 6, 6.5 o superior. Más de 5.5 solo si el partido es claramente abierto; si dudas, publica 4.5.";
  }
  if (s === "tennis") {
    return "SEGURO y básico: ganador del partido, o Más de 19.5 / 20.5 games. PROHIBIDO 2-0 en sets y hándicaps de más de 2.5 games.";
  }
  if (s === "american_football") {
    return "SEGURO: ganador del favorito, o Más de 41.5 a 44.5 puntos. PROHIBIDO totales de 47.5 o más y hándicaps mayores a -3.5.";
  }
  return "";
}

function formatLine(n) {
  const rounded = Math.round(n * 2) / 2;
  if (Number.isInteger(rounded)) return String(rounded);
  return rounded.toFixed(1);
}

function applyOver(full, word, raw, rule) {
  const line = Number.parseFloat(String(raw).replace(",", "."));
  if (!Number.isFinite(line) || line < rule.min) return full;
  if (rule.max != null && line > rule.max) return full;
  let next = line - rule.shave;
  if (rule.ceiling != null && next > rule.ceiling) next = rule.ceiling;
  if (rule.floor != null && next < rule.floor) next = rule.floor;
  if (!(next < line)) return full;
  return `${word} ${formatLine(next)}`;
}

function softenOverWhere(text, decide) {
  return String(text).replace(
    /(m[aá]s de|over)\s*\+?\s*(\d+(?:[.,]\d+)?)/gi,
    (full, word, raw) => {
      const line = Number.parseFloat(String(raw).replace(",", "."));
      if (!Number.isFinite(line)) return full;
      const next = decide(line);
      if (next == null || !(next < line)) return full;
      return `${word} ${formatLine(next)}`;
    }
  );
}

function softenOver(text, rule) {
  return String(text).replace(
    /(m[aá]s de|over)\s*\+?\s*(\d+(?:[.,]\d+)?)/gi,
    (full, word, raw) => applyOver(full, word, raw, rule)
  );
}

function softenFavoriteSpread(text, ceiling) {
  return String(text).replace(
    /(^|[^\d])-\s*(\d+(?:[.,]\d+)?)/g,
    (full, prefix, raw) => {
      const line = Number.parseFloat(String(raw).replace(",", "."));
      if (!Number.isFinite(line) || line <= ceiling || line > 30) return full;
      let next = line - 3;
      if (next > ceiling) next = ceiling;
      if (next < 3.5) next = 3.5;
      if (!(next < line)) return full;
      return `${prefix}-${formatLine(next)}`;
    }
  );
}

function softenPick(pick, sport = "") {
  const original = String(pick || "").trim();
  if (!original) return original;
  const s = canonSport(sport);
  let text = original;

  if (s === "basketball") {
    text = softenOverWhere(text, (line) => {
      if (line >= 218) return Math.min(217.5, Math.max(208.5, line - 3));
      if (line >= 40 && line <= 80) return Math.min(39.5, Math.max(36.5, line - 3));
      if (line >= 23 && line <= 35) return Math.min(22.5, line - 3);
      if (line > 19.5 && line < 22) return Math.max(16.5, line - 3);
      return null;
    });
    text = softenFavoriteSpread(text, 7.5);
  } else if (s === "hockey") {
    text = softenOver(text, { min: 5.5, shave: 2, floor: 4.5, ceiling: 4.5 });
  } else if (s === "tennis") {
    if (/2\s*[-–]\s*0|en\s+2\s+sets|straight sets|barrida/i.test(text)) {
      text = "Ganador del partido";
    } else {
      text = softenOver(text, { min: 21.5, shave: 2, floor: 19.5, ceiling: 20.5 });
      text = softenFavoriteSpread(text, 2.5);
    }
  } else if (s === "american_football") {
    text = softenOver(text, { min: 45, shave: 3, floor: 41.5, ceiling: 44.5 });
    text = softenFavoriteSpread(text, 3.5);
  }

  return text;
}

module.exports = {
  canonSport,
  sportSafetyNote,
  softenPick,
};
