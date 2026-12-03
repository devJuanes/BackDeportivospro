/**
 * Recorre tips pendientes de hoy (Bogotá) y baja líneas altas
 * de baloncesto, hockey, tenis y fútbol americano.
 * No toca ganados, perdidos ni partidos que ya tienen marcador.
 *
 * Uso: node src/scripts/softenPendingLines.js
 */
require("dotenv").config();
const { db } = require("../config/database");
const { formatDateInTimezone } = require("../utils/helpers");
const { canonSport, softenPick } = require("../utils/safeLine");
const logger = require("../utils/logger");

const TABLES = ["abet", "abetvip"];
const CLOSED = new Set([
  "won",
  "lost",
  "void",
  "ganado",
  "ganada",
  "perdido",
  "perdida",
  "ended",
]);

function rowDay(value, tz) {
  if (!value) return "";
  const s = String(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const parsed = new Date(s);
  if (Number.isNaN(parsed.getTime())) return s.slice(0, 10);
  return formatDateInTimezone(parsed, tz);
}

async function loadTable(table) {
  const byId = new Map();
  const queries = [
    db.from(table).select("*").eq("state", "pending").limit(500),
    db.from(table).select("*").eq("state", "pendiente").limit(500),
    db.from(table).select("*").order("created_at", { ascending: false }).limit(400),
  ];
  for (const query of queries) {
    try {
      const { data, error } = await query;
      if (error) {
        logger.warn(`soften ${table}: ${error.message}`);
        continue;
      }
      for (const row of data || []) {
        if (row?.id != null) byId.set(String(row.id), row);
      }
    } catch (error) {
      logger.warn(`soften ${table}: ${error.message}`);
    }
  }
  return [...byId.values()];
}

async function main() {
  const tz = process.env.FACTORY_TIMEZONE || "America/Bogota";
  const today = formatDateInTimezone(new Date(), tz);
  const from = formatDateInTimezone(new Date(Date.now() - 36 * 60 * 60 * 1000), tz);
  let changed = 0;
  let scanned = 0;

  for (const table of TABLES) {
    const rows = await loadTable(table);
    for (const row of rows) {
      scanned += 1;
      const state = String(row.state || row.outcome || "").toLowerCase();
      if (CLOSED.has(state)) continue;
      if (rowDay(row.match_date, tz) < from) continue;
      const sport = canonSport(row.sport);
      if (!["basketball", "hockey", "tennis", "american_football"].includes(sport)) continue;
      const scored = (Number(row.home_goals) || 0) + (Number(row.away_goals) || 0);
      if (scored > 0) continue;
      const next = softenPick(row.prediction, sport);
      if (!next || next === String(row.prediction || "").trim()) continue;
      const { error } = await db.from(table).eq("id", row.id).update({
        prediction: next,
        updated_at: new Date().toISOString(),
      });
      if (error) {
        logger.warn(`soften update ${table} ${row.id}: ${error.message}`);
        continue;
      }
      changed += 1;
      logger.info(
        `[soften] ${table} ${row.home_team_name || "?"} vs ${row.away_team_name || "?"}: "${row.prediction}" → "${next}"`
      );
    }
  }

  logger.info(`[soften] revisados ${scanned}, corregidos ${changed}, desde ${from}`);
  console.log(JSON.stringify({ ok: true, scanned, changed, today, from }));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
