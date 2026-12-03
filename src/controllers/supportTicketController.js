const { db } = require("../config/database");
const { sendSupportTicketAlert } = require("../services/mailService");
const logger = require("../utils/logger");

const CATEGORIES = new Set([
  "cuenta",
  "pronosticos",
  "vip",
  "pagos",
  "comunidad",
  "otro",
]);

function nowIso() {
  return new Date().toISOString();
}

async function loadPfUser(userId) {
  try {
    const { data, error } = await db
      .from("pf_users")
      .select("id,email,name")
      .eq("id", userId)
      .limit(1)
      .maybeSingle();
    if (error) return null;
    return data || null;
  } catch {
    return null;
  }
}

/**
 * POST /api/support/tickets
 * Body: { subject, body, category?, email?, name? }
 */
async function createTicket(req, res) {
  try {
    const userId = String(req.userId || "").trim();
    if (!userId) {
      return res.status(401).json({ ok: false, error: "No autenticado" });
    }

    const body = req.body || {};
    const subject = String(body.subject || "").trim().slice(0, 120);
    const message = String(body.body || body.message || "").trim().slice(0, 4000);
    let category = String(body.category || "otro")
      .trim()
      .toLowerCase();
    if (!CATEGORIES.has(category)) category = "otro";

    if (subject.length < 4) {
      return res.status(400).json({
        ok: false,
        error: "invalid_subject",
        message: "El asunto debe tener al menos 4 caracteres",
      });
    }
    if (message.length < 10) {
      return res.status(400).json({
        ok: false,
        error: "invalid_body",
        message: "Describe el problema con al menos 10 caracteres",
      });
    }

    // Máx. 5 tickets abiertos / en progreso por usuario
    const { data: openRows, error: openErr } = await db
      .from("pf_support_tickets")
      .select("id")
      .eq("user_id", userId)
      .in("status", ["open", "in_progress"])
      .limit(10);
    if (openErr) throw new Error(openErr.message);
    const openCount = Array.isArray(openRows) ? openRows.length : 0;
    if (openCount >= 5) {
      return res.status(429).json({
        ok: false,
        error: "too_many_open",
        message:
          "Tienes demasiados tickets abiertos. Espera respuesta o cierra alguno.",
      });
    }

    const pf = await loadPfUser(userId);
    const email =
      String(body.email || body.user_email || pf?.email || "").trim() || null;
    const name =
      String(body.name || body.user_name || pf?.name || "").trim() || null;

    const row = {
      user_id: userId,
      user_email: email,
      user_name: name,
      category,
      subject,
      body: message,
      status: "open",
      admin_notes: null,
      created_at: nowIso(),
      updated_at: nowIso(),
      resolved_at: null,
    };

    const { data, error } = await db.from("pf_support_tickets").insert(row);
    if (error) throw new Error(error.message);

    const created =
      Array.isArray(data) && data.length ? data[0] : data || row;

    void sendSupportTicketAlert(created).catch((err) => {
      logger.warn(`[support] no se pudo avisar por correo: ${err.message}`);
    });

    return res.status(201).json({
      ok: true,
      message: "Ticket registrado",
      data: created,
    });
  } catch (e) {
    return res.status(500).json({
      ok: false,
      error: "SupportTicketError",
      message: e.message,
    });
  }
}

/**
 * GET /api/support/tickets — tickets del usuario autenticado
 */
async function listMyTickets(req, res) {
  try {
    const userId = String(req.userId || "").trim();
    const { data, error } = await db
      .from("pf_support_tickets")
      .select(
        "id,category,subject,body,status,created_at,updated_at,resolved_at",
      )
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .limit(50);
    if (error) throw new Error(error.message);
    return res.json({ ok: true, data: data || [] });
  } catch (e) {
    return res.status(500).json({
      ok: false,
      error: "SupportTicketError",
      message: e.message,
    });
  }
}

/**
 * GET /api/support/tickets/:id — detalle propio
 */
async function getMyTicket(req, res) {
  try {
    const userId = String(req.userId || "").trim();
    const id = String(req.params.id || "").trim();
    if (!id) {
      return res.status(400).json({ ok: false, message: "id requerido" });
    }
    const { data, error } = await db
      .from("pf_support_tickets")
      .select("*")
      .eq("id", id)
      .eq("user_id", userId)
      .limit(1)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) {
      return res.status(404).json({ ok: false, message: "Ticket no encontrado" });
    }
    return res.json({ ok: true, data });
  } catch (e) {
    return res.status(500).json({
      ok: false,
      error: "SupportTicketError",
      message: e.message,
    });
  }
}

/**
 * POST /api/support/tickets/:id/notify
 * El cliente web guarda el ticket en MatuDB y pide este aviso al equipo.
 */
async function notifyTicket(req, res) {
  try {
    const userId = String(req.userId || "").trim();
    const id = String(req.params.id || "").trim();
    if (!id) {
      return res.status(400).json({ ok: false, message: "id requerido" });
    }
    const { data, error } = await db
      .from("pf_support_tickets")
      .select("*")
      .eq("id", id)
      .eq("user_id", userId)
      .limit(1)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) {
      return res.status(404).json({ ok: false, message: "Ticket no encontrado" });
    }
    const mail = await sendSupportTicketAlert(data);
    return res.json({ ok: true, mailed: Boolean(mail?.sent) });
  } catch (e) {
    return res.status(500).json({
      ok: false,
      error: "SupportTicketError",
      message: e.message,
    });
  }
}

module.exports = { createTicket, listMyTickets, getMyTicket, notifyTicket };
