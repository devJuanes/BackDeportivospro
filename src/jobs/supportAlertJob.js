/**
 * Los tickets se crean directo en MatuDB. Este ciclo avisa por correo
 * los que aún no se notificaron, sin depender de que el cliente llame al API.
 */
const fs = require("fs");
const path = require("path");
const { db } = require("../config/database");
const logger = require("../utils/logger");
const { sendSupportTicketAlert } = require("../services/mailService");

const STORE = path.join(__dirname, "../../data/support-mail-sent.json");
const LOOKBACK_MS = 12 * 60 * 60 * 1000;
let running = false;

function readSent() {
  try {
    const raw = JSON.parse(fs.readFileSync(STORE, "utf8"));
    return new Set(Array.isArray(raw) ? raw.map(String) : []);
  } catch {
    return new Set();
  }
}

function writeSent(ids) {
  const list = Array.from(ids).slice(-400);
  fs.mkdirSync(path.dirname(STORE), { recursive: true });
  fs.writeFileSync(STORE, JSON.stringify(list));
}

async function notifyPendingSupportTickets() {
  if (running) return;
  running = true;
  try {
    const since = new Date(Date.now() - LOOKBACK_MS).toISOString();
    const { data, error } = await db
      .from("pf_support_tickets")
      .select("*")
      .gte("created_at", since)
      .order("created_at", { ascending: false })
      .limit(40);
    if (error) throw new Error(error.message);
    const rows = Array.isArray(data) ? data : [];
    const sent = readSent();
    let mailed = 0;
    for (const row of rows) {
      const id = String(row.id || "").trim();
      if (!id || sent.has(id)) continue;
      const result = await sendSupportTicketAlert(row);
      if (!result?.sent) {
        logger.warn(`[support-mail] no enviado ${id}: ${result?.reason || "error"}`);
        continue;
      }
      sent.add(id);
      mailed += 1;
    }
    if (mailed) {
      writeSent(sent);
      logger.info(`[support-mail] avisos enviados: ${mailed}`);
    }
  } catch (e) {
    logger.warn(`[support-mail] ciclo falló: ${e.message}`);
  } finally {
    running = false;
  }
}

function startSupportAlertJob() {
  const everyMs = Math.max(20000, Number(process.env.SUPPORT_ALERT_MS) || 45000);
  setTimeout(() => {
    void notifyPendingSupportTickets();
  }, 4000);
  setInterval(() => {
    void notifyPendingSupportTickets();
  }, everyMs);
  logger.info(`[support-mail] activo cada ${Math.round(everyMs / 1000)}s`);
}

module.exports = { startSupportAlertJob, notifyPendingSupportTickets };
