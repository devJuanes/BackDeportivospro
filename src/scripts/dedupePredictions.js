/**
 * Borra pronósticos duplicados: mismo partido + mismo ángulo de mercado
 * (canonicalDedupeKey: "gana", "ganador", "victoria" = lo mismo), filas sin
 * equipos reales ("Local vs Visitante"), y deja como máximo N ángulos por cruce.
 * Rellena `dedupe_key` en las filas que se quedan (índice UNIQUE en BD).
 *
 * Uso:
 *   node src/scripts/dedupePredictions.js --dry-run      (solo cuenta, no borra)
 *   node src/scripts/dedupePredictions.js
 *   node src/scripts/dedupePredictions.js --date=2026-10-30
 *   node src/scripts/dedupePredictions.js --all
 */
require("dotenv").config();
const { db } = require("../config/database");
const { formatDateInTimezone } = require("../utils/helpers");
const {
  marketDedupeKey,
  fixtureTierDedupeKey,
} = require("../utils/predictionDedupe");
const {
  getMaxPicksPerMatch,
  marketAngle,
  pickLabel,
  isSettledPick,
  canonicalDedupeKey,
  hasRealTeams,
} = require("../utils/pickVolume");
const logger = require("../utils/logger");

const TABLES = [
  process.env.DP_PREDICTIONS_TABLE || "dp_predictions",
  process.env.FACTORY_PROD_FREE_TABLE || "abet",
  process.env.FACTORY_PROD_VIP_TABLE || "abetvip",
  process.env.FACTORY_FREE_TABLE || "free_picks",
  process.env.FACTORY_VIP_TABLE || "vip_picks",
];

function todayIso() {
  return formatDateInTimezone(new Date(), process.env.FACTORY_TIMEZONE || "America/Bogota");
}

function parseArgs() {
  const out = { date: null, all: false, dryRun: false };
  for (const arg of process.argv.slice(2)) {
    if (arg === "--all") out.all = true;
    if (arg === "--dry-run") out.dryRun = true;
    if (arg.startsWith("--date=")) out.date = arg.slice(7).trim();
  }
  return out;
}

function rank(row) {
  let n = Number(row.confidence) || 0;
  if (isSettledPick(row)) n += 1000;
  const created = Date.parse(row.created_at || "") || 0;
  return n * 1e13 + (1e13 - created);
}

async function loadTable(table, matchDate) {
  let query = db.from(table).select("*").order("created_at", { ascending: true }).limit(5000);
  if (matchDate) query = query.eq("match_date", matchDate);
  const { data, error } = await query;
  if (error) {
    logger.warn(`[dedupe] ${table} load: ${error.message}`);
    return [];
  }
  return data || [];
}

function idsToDrop(rows) {
  const max = getMaxPicksPerMatch();
  const keepIds = new Set();

  const byFixture = new Map();
  for (const row of rows) {
    if (!row?.id) continue;
    if (!hasRealTeams(row)) continue; // "Local vs Visitante": basura, se borra
    const fk = fixtureTierDedupeKey(row);
    if (!fk) continue;
    if (!byFixture.has(fk)) byFixture.set(fk, []);
    byFixture.get(fk).push(row);
  }

  for (const group of byFixture.values()) {
    // Liquidados (won/lost) se conservan: 1 por clave canónica (el resto es copia).
    const settledByKey = new Map();
    for (const s of group.filter(isSettledPick)) {
      const k = canonicalDedupeKey(s) || s.id;
      const prev = settledByKey.get(k);
      if (!prev || rank(s) > rank(prev)) settledByKey.set(k, s);
    }
    const settled = [...settledByKey.values()];
    for (const s of settled) keepIds.add(s.id);

    const pending = group.filter((p) => !isSettledPick(p));
    const bestByMarket = new Map();
    for (const row of pending) {
      const mk = canonicalDedupeKey(row);
      if (!mk || settledByKey.has(mk)) continue;
      const prev = bestByMarket.get(mk);
      if (!prev || rank(row) > rank(prev)) bestByMarket.set(mk, row);
    }

    const usedFam = new Set(settled.map((p) => marketAngle(pickLabel(p))));
    const slots = Math.max(0, max - settled.length);
    const ranked = [...bestByMarket.values()].sort((a, b) => rank(b) - rank(a));
    let taken = 0;
    for (const candidate of ranked) {
      if (taken >= slots) break;
      const fam = marketAngle(pickLabel(candidate));
      if (usedFam.has(fam)) continue;
      usedFam.add(fam);
      keepIds.add(candidate.id);
      taken += 1;
    }
  }

  return {
    drop: rows.filter((row) => row?.id && !keepIds.has(row.id)),
    keep: rows.filter((row) => row?.id && keepIds.has(row.id)),
  };
}

/** Rellena dedupe_key en las filas conservadas (si la columna existe). */
async function backfillKeys(table, rows) {
  let updated = 0;
  for (const row of rows) {
    const key = canonicalDedupeKey(row);
    if (!key || row.dedupe_key === key) continue;
    const { error } = await db.from(table).eq("id", row.id).update({ dedupe_key: key });
    if (error) {
      if (/dedupe_key/i.test(String(error.message || ""))) return updated; // columna aún no migrada
      logger.warn(`[dedupe] ${table} backfill ${row.id}: ${error.message}`);
      continue;
    }
    updated += 1;
  }
  return updated;
}

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((resolve) => setTimeout(() => resolve({ error: { message: "timeout" } }), ms)),
  ]);
}

async function deleteIds(table, ids) {
  const chunkSize = 15;
  let removed = 0;
  for (let i = 0; i < ids.length; i += chunkSize) {
    const slice = ids.slice(i, i + chunkSize);
    const results = await Promise.all(
      slice.map((id) => withTimeout(db.from(table).eq("id", id).delete(), 12000))
    );
    for (const r of results) {
      if (!r?.error) removed += 1;
    }
    logger.info(`[dedupe] ${table} ${Math.min(i + slice.length, ids.length)}/${ids.length} (-${removed})`);
  }
  return removed;
}

async function dedupeTable(table, matchDate, dryRun = false) {
  let removed = 0;
  let scanned = 0;
  let lastKept = 0;
  let wouldDrop = 0;
  for (let pass = 0; pass < 12; pass += 1) {
    const rows = await loadTable(table, matchDate);
    scanned = Math.max(scanned, rows.length);
    const { drop, keep } = idsToDrop(rows);
    logger.info(`[dedupe] ${table} pass ${pass + 1}: scanned=${rows.length} drop=${drop.length}`);
    if (dryRun) {
      wouldDrop = drop.length;
      lastKept = keep.length;
      break;
    }
    if (!drop.length) {
      lastKept = rows.length;
      await backfillKeys(table, keep);
      break;
    }
    const passRemoved = await deleteIds(table, drop.map((r) => r.id));
    removed += passRemoved;
    lastKept = Math.max(0, rows.length - passRemoved);
    if (passRemoved === 0) break;
  }
  return { table, scanned, removed, kept: lastKept, ...(dryRun ? { would_drop: wouldDrop } : {}) };
}

async function runDedupePredictions(options = {}) {
  const day =
    options.date && /^\d{4}-\d{2}-\d{2}$/.test(options.date) ? options.date : options.all ? null : todayIso();
  const results = [];
  for (const table of TABLES) {
    results.push(await dedupeTable(table, day, options.dryRun === true));
  }
  return { date: day || "all", dry_run: options.dryRun === true, maxPerMatch: getMaxPicksPerMatch(), results };
}

async function main() {
  const args = parseArgs();
  const result = await runDedupePredictions({
    date: args.date,
    all: args.all,
    dryRun: args.dryRun,
  });
  logger.info(`[dedupe] ${JSON.stringify(result)}`);
  console.log(JSON.stringify({ ok: true, ...result }, null, 2));
}

if (require.main === module) {
  main().catch((error) => {
    logger.error(`[dedupe] ${error.message}`);
    process.exit(1);
  });
}

module.exports = { runDedupePredictions };
