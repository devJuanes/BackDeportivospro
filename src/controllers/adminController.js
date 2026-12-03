/**
 * Admin MatuPicks — VIP, tips settle, factory, modales in-app.
 * Auth: isAdminHttpRequest (JWT + pf_users.is_admin / ADMIN_EMAILS).
 */
const { db } = require("../config/database");
const { isAdminHttpRequest } = require("../utils/adminHttpAuth");
const {
  getUserIdFromBearer,
  getUserIdFromBearerAsync,
  getEmailFromBearer,
  getEmailFromBearerAsync,
} = require("../utils/jwtAdmin");
const {
  mintPortalToken,
  peekPortalToken,
  revokePortalToken,
} = require("../services/adminPortalService");
const { setFactoryEnabled, getFactoryStatus, runFactoryCycleNow, setAutoSettleEnabled } = require("../services/factoryService");
const { preserveSettledOutcome } = require("../utils/preserveSettledOutcome");
const {
  getStats: getTeamsStats,
  rebuildIndex: rebuildTeamsIndex,
} = require("../services/teamsService");
const { clearBodyCache } = require("../controllers/teamsController");
const { formatDateInTimezone } = require("../utils/helpers");

function nowIso() {
  return new Date().toISOString();
}

async function requireAdmin(req, res) {
  if (!(await isAdminHttpRequest(req))) {
    res.status(403).json({
      ok: false,
      error: "forbidden",
      message: "Se requiere administrador (pf_users.is_admin o ADMIN_EMAILS).",
    });
    return false;
  }
  return true;
}

function plantTable(tier) {
  const t = String(tier || "free").toLowerCase();
  if (t === "vip" || t === "premium") return "abetvip";
  if (t === "live") return "abetlive";
  return "abet";
}

/** GET /api/admin/me */
async function me(req, res) {
  try {
    const ok = await isAdminHttpRequest(req);
    return res.json({ ok: true, isAdmin: ok });
  } catch (e) {
    return res.status(500).json({ ok: false, message: e.message });
  }
}

/**
 * POST /api/admin/portal/open
 * Genera un token de ruta por sesión (path dinámico /ops/:token).
 */
async function openPortal(req, res) {
  try {
    if (!(await requireAdmin(req, res))) return;
    const auth = req.get("authorization");
    const userId =
      (await getUserIdFromBearerAsync(auth)) || getUserIdFromBearer(auth) || "";
    const email =
      (await getEmailFromBearerAsync(auth)) || getEmailFromBearer(auth) || "";
    if (!userId && !email) {
      return res.status(401).json({ ok: false, message: "Sesión inválida" });
    }
    const minted = mintPortalToken({ userId, email });
    return res.json({
      ok: true,
      token: minted.token,
      path: `/ops/${minted.token}`,
      expiresAt: minted.expiresAt,
      ttlMs: minted.ttlMs,
    });
  } catch (e) {
    return res.status(500).json({ ok: false, message: e.message });
  }
}

/** GET /api/admin/portal/validate/:token */
async function validatePortal(req, res) {
  try {
    if (!(await requireAdmin(req, res))) return;
    const token = String(req.params.token || "").trim();
    const row = peekPortalToken(token);
    if (!row) {
      return res.status(403).json({
        ok: false,
        valid: false,
        message: "Token de portal inválido o expirado",
      });
    }
    const auth = req.get("authorization");
    const userId =
      (await getUserIdFromBearerAsync(auth)) || getUserIdFromBearer(auth) || "";
    const email = (
      (await getEmailFromBearerAsync(auth)) ||
      getEmailFromBearer(auth) ||
      ""
    )
      .trim()
      .toLowerCase();
    const sameUser =
      (row.userId && userId && row.userId === userId) ||
      (row.email && email && row.email === email);
    if (!sameUser) {
      return res.status(403).json({
        ok: false,
        valid: false,
        message: "El token no corresponde a esta sesión",
      });
    }
    return res.json({
      ok: true,
      valid: true,
      expiresAt: new Date(row.expiresAt).toISOString(),
      email: row.email || null,
    });
  } catch (e) {
    return res.status(500).json({ ok: false, message: e.message });
  }
}

/** POST /api/admin/portal/close  body: { token } */
async function closePortal(req, res) {
  try {
    if (!(await requireAdmin(req, res))) return;
    revokePortalToken(req.body?.token);
    return res.json({ ok: true });
  } catch (e) {
    return res.status(500).json({ ok: false, message: e.message });
  }
}

/** GET /api/admin/vip-requests?status=pending */
async function listVipRequests(req, res) {
  try {
    if (!(await requireAdmin(req, res))) return;
    const status = String(req.query.status || "").trim().toLowerCase();
    let q = db.from("vip_requests").select("*").order("created_at", { ascending: false }).limit(200);
    if (status && ["pending", "approved", "rejected"].includes(status)) {
      q = q.eq("status", status);
    }
    const { data, error } = await q;
    if (error) throw new Error(error.message);
    return res.json({ ok: true, data: data || [] });
  } catch (e) {
    return res.status(500).json({ ok: false, message: e.message });
  }
}

/**
 * POST /api/admin/vip-requests/:id/decide
 * body: { action: 'approve'|'reject', notes?, vip_days? }
 */
async function decideVipRequest(req, res) {
  try {
    if (!(await requireAdmin(req, res))) return;
    const id = String(req.params.id || "").trim();
    const action = String(req.body?.action || "").toLowerCase();
    const notes = String(req.body?.notes || "").trim() || null;
    const vipDays = Math.max(1, Number(req.body?.vip_days) || 30);

    if (!id || !["approve", "reject"].includes(action)) {
      return res.status(400).json({ ok: false, message: "action debe ser approve|reject" });
    }

    const { data: rows, error: rErr } = await db.from("vip_requests").select("*").eq("id", id).limit(1);
    if (rErr) throw new Error(rErr.message);
    const row = Array.isArray(rows) ? rows[0] : rows;
    if (!row) return res.status(404).json({ ok: false, message: "Solicitud no encontrada" });

    const status = action === "approve" ? "approved" : "rejected";
    const { error: uErr } = await db
      .from("vip_requests")
      .eq("id", id)
      .update({ status, notes, updated_at: nowIso() });
    if (uErr) throw new Error(uErr.message);

    if (action === "approve" && row.user_id) {
      const expires = new Date(Date.now() + vipDays * 24 * 60 * 60 * 1000).toISOString();
      const { error: pErr } = await db
        .from("pf_users")
        .eq("id", row.user_id)
        .update({
          is_vip: true,
          vip_expires_at: expires,
          updated_at: nowIso(),
        });
      if (pErr) {
        // fallback by email
        if (row.user_email) {
          await db
            .from("pf_users")
            .eq("email", row.user_email)
            .update({ is_vip: true, vip_expires_at: expires, updated_at: nowIso() });
        }
      }
    }

    return res.json({ ok: true, status, id });
  } catch (e) {
    return res.status(500).json({ ok: false, message: e.message });
  }
}

/** GET /api/admin/users?q=&filter=all|vip|free|admin */
async function listUsers(req, res) {
  try {
    if (!(await requireAdmin(req, res))) return;
    const q = String(req.query.q || "").trim().toLowerCase();
    const filter = String(req.query.filter || "all").trim().toLowerCase();
    const limit = Math.min(500, Math.max(20, Number(req.query.limit) || 200));
    let query = db
      .from("pf_users")
      .select(
        "id,name,email,phone,is_vip,vip_expires_at,is_admin,is_active,coins_balance,created_at,updated_at,last_login_at",
      )
      .order("created_at", { ascending: false })
      .limit(limit);
    const { data, error } = await query;
    if (error) throw new Error(error.message);
    const now = Date.now();
    let rows = (data || []).map((u) => {
      const expires = u.vip_expires_at ? new Date(u.vip_expires_at).getTime() : null;
      const vipActive =
        Boolean(u.is_vip) && (!expires || Number.isNaN(expires) || expires > now);
      const createdMs = u.created_at ? new Date(u.created_at).getTime() : null;
      const tenureDays =
        createdMs && Number.isFinite(createdMs)
          ? Math.max(0, Math.floor((now - createdMs) / 86400000))
          : null;
      return {
        ...u,
        coins_balance: Math.max(0, Number(u.coins_balance) || 0),
        vip_active: vipActive,
        tenure_days: tenureDays,
      };
    });
    const stats = {
      total: rows.length,
      vip: rows.filter((u) => u.vip_active).length,
      free: rows.filter((u) => !u.vip_active).length,
      admin: rows.filter((u) => Boolean(u.is_admin)).length,
    };
    if (filter === "vip") rows = rows.filter((u) => u.vip_active);
    else if (filter === "free") rows = rows.filter((u) => !u.vip_active);
    else if (filter === "admin") rows = rows.filter((u) => Boolean(u.is_admin));
    if (q) {
      rows = rows.filter(
        (u) =>
          String(u.email || "").toLowerCase().includes(q) ||
          String(u.name || "").toLowerCase().includes(q) ||
          String(u.id || "").toLowerCase().includes(q),
      );
    }
    return res.json({ ok: true, data: rows, stats });
  } catch (e) {
    return res.status(500).json({ ok: false, message: e.message });
  }
}

/**
 * PATCH /api/admin/users/:id
 * body: { is_vip?, vip_days?, clear_expiry?, is_admin?, is_active?, coins_balance?, coins_delta? }
 */
async function patchUser(req, res) {
  try {
    if (!(await requireAdmin(req, res))) return;
    const id = String(req.params.id || "").trim();
    if (!id) return res.status(400).json({ ok: false, message: "id requerido" });
    const body = req.body || {};
    const patch = { updated_at: nowIso() };
    if (typeof body.is_vip === "boolean") {
      patch.is_vip = body.is_vip;
      if (body.is_vip) {
        const days = Math.max(1, Number(body.vip_days) || 30);
        patch.vip_expires_at = new Date(Date.now() + days * 86400000).toISOString();
      } else if (body.clear_expiry !== false) {
        patch.vip_expires_at = null;
      }
    }
    if (typeof body.is_admin === "boolean") patch.is_admin = body.is_admin;
    if (typeof body.is_active === "boolean") patch.is_active = body.is_active;

    const hasBalance = body.coins_balance != null && body.coins_balance !== "";
    const hasDelta = body.coins_delta != null && body.coins_delta !== "";
    if (hasBalance || hasDelta) {
      const { data: curRows, error: cErr } = await db
        .from("pf_users")
        .select("coins_balance")
        .eq("id", id)
        .limit(1);
      if (cErr) throw new Error(cErr.message);
      const cur = Array.isArray(curRows) ? curRows[0] : curRows;
      if (!cur) return res.status(404).json({ ok: false, message: "Usuario no encontrado" });
      const current = Math.max(0, Number(cur.coins_balance) || 0);
      if (hasBalance) {
        patch.coins_balance = Math.max(0, Math.round(Number(body.coins_balance) || 0));
      } else {
        patch.coins_balance = Math.max(0, current + Math.round(Number(body.coins_delta) || 0));
      }
    }

    const { error } = await db.from("pf_users").eq("id", id).update(patch);
    if (error) throw new Error(error.message);
    return res.json({ ok: true, id, patch });
  } catch (e) {
    return res.status(500).json({ ok: false, message: e.message });
  }
}

/** GET /api/admin/tips?tier=free|vip|live&date=&state=&limit= */
async function listTips(req, res) {
  try {
    if (!(await requireAdmin(req, res))) return;
    const tier = String(req.query.tier || "free").toLowerCase();
    const table = plantTable(tier);
    const date = String(req.query.date || "").trim().slice(0, 10);
    const state = String(req.query.state || "").trim().toLowerCase();
    const limit = Math.min(500, Math.max(20, Number(req.query.limit) || 400));
    const tz = process.env.FACTORY_TIMEZONE || "America/Bogota";

    function rowDay(row) {
      const raw = row?.match_date;
      if (!raw) return "";
      const s = String(raw);
      if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
      const parsed = new Date(s);
      if (Number.isNaN(parsed.getTime())) return s.slice(0, 10);
      return formatDateInTimezone(parsed, tz);
    }

    const pulls = [
      db.from(table).select("*").order("created_at", { ascending: false }).limit(limit),
    ];
    if (date) {
      pulls.push(
        db
          .from(table)
          .select("*")
          .eq("match_date", date)
          .order("created_at", { ascending: false })
          .limit(limit)
      );
    }
    const results = await Promise.all(pulls);
    const byId = new Map();
    let firstError = null;
    for (const result of results) {
      if (result.error) {
        firstError = result.error;
        continue;
      }
      for (const row of result.data || []) {
        if (row?.id != null) byId.set(String(row.id), row);
      }
    }
    if (byId.size === 0 && firstError) throw new Error(firstError.message);
    let data = [...byId.values()];
    if (date) data = data.filter((row) => rowDay(row) === date);
    if (state && ["pending", "won", "lost", "live", "void", "ended"].includes(state)) {
      data = data.filter((row) => String(row.state || "").toLowerCase() === state);
    }
    return res.json({ ok: true, tier, table, data });
  } catch (e) {
    return res.status(500).json({ ok: false, message: e.message });
  }
}

/**
 * POST /api/admin/tips/settle
 * body: { tier: 'free'|'vip'|'live', id, state: 'won'|'lost'|'pending'|'live', live_ended?, home_goals?, away_goals?, minute? }
 */
async function settleTip(req, res) {
  try {
    if (!(await requireAdmin(req, res))) return;
    const tier = String(req.body?.tier || "free").toLowerCase();
    const id = String(req.body?.id || "").trim();
    const stateIn = String(req.body?.state || "").toLowerCase();
    if (!id || !["won", "lost", "pending", "live", "void", "ended"].includes(stateIn)) {
      return res.status(400).json({ ok: false, message: "id y state (won|lost|pending|live|void|ended) requeridos" });
    }
    const table = plantTable(tier);
    const { data: curRows } = await db.from(table).select("*").eq("id", id).limit(1);
    const current = Array.isArray(curRows) ? curRows[0] : curRows;
    if (!current) return res.status(404).json({ ok: false, message: "Tip no encontrado" });

    const preserved = preserveSettledOutcome(current, stateIn, stateIn);
    // Admin puede forzar: si pide won/lost explícito, respetar (override)
    const force = ["won", "lost", "void"].includes(stateIn);
    const finalState = force ? stateIn : preserved.state;
    const finalOutcome = force ? stateIn : preserved.outcome;

    const patch = {
      updated_at: nowIso(),
      state: finalState === "ended" ? "ended" : finalState,
    };
    if (tier === "live") {
      patch.outcome = finalOutcome;
      if (typeof req.body.live_ended === "boolean") {
        patch.live_ended = req.body.live_ended;
      } else if (["won", "lost", "void", "ended", "pending"].includes(stateIn) && stateIn !== "live") {
        patch.live_ended = true;
      }
      if (stateIn === "live") {
        patch.live_ended = false;
        patch.state = "live";
        if (!force) patch.outcome = current.outcome || null;
      }
    }
    if (req.body.home_goals != null) patch.home_goals = Number(req.body.home_goals) || 0;
    if (req.body.away_goals != null) patch.away_goals = Number(req.body.away_goals) || 0;
    if (req.body.minute != null) patch.minute = Number(req.body.minute) || 0;

    const { error } = await db.from(table).eq("id", id).update(patch);
    if (error) throw new Error(error.message);
    return res.json({ ok: true, table, id, patch });
  } catch (e) {
    return res.status(500).json({ ok: false, message: e.message });
  }
}

/**
 * POST /api/admin/tips
 * body: { tier, home_team_name, away_team_name, prediction, odds?, confidence?, sport?, league?, match_date?, match_hour?, analysis? }
 */
async function createTip(req, res) {
  try {
    if (!(await requireAdmin(req, res))) return;
    const tier = String(req.body?.tier || "free").toLowerCase();
    const table = plantTable(tier);
    const home = String(req.body?.home_team_name || "").trim();
    const away = String(req.body?.away_team_name || "").trim();
    const prediction = String(req.body?.prediction || "").trim();
    if (!home || !away || !prediction) {
      return res.status(400).json({ ok: false, message: "home_team_name, away_team_name y prediction requeridos" });
    }
    const today = new Date().toISOString().slice(0, 10);
    const row = {
      sport: String(req.body?.sport || "football").toLowerCase(),
      league: String(req.body?.league || "").trim() || "Manual",
      home_team_name: home,
      away_team_name: away,
      home_team_logo: String(req.body?.home_team_logo || ""),
      away_team_logo: String(req.body?.away_team_logo || ""),
      prediction,
      odds: Number(req.body?.odds) || null,
      confidence: Number(req.body?.confidence) || null,
      match_date: String(req.body?.match_date || today).slice(0, 10),
      match_hour: String(req.body?.match_hour || "00:00").slice(0, 5),
      state: tier === "live" ? "live" : "pending",
      home_goals: 0,
      away_goals: 0,
      minute: 0,
      created_at: nowIso(),
      updated_at: nowIso(),
    };
    if (tier === "live") {
      row.outcome = null;
      row.live_ended = false;
      row.ai_rationale = String(req.body?.analysis || "").trim() || null;
    } else if (req.body?.analysis) {
      row.analysis = String(req.body.analysis);
    }

    const { data, error } = await db.from(table).insert(row);
    if (error) throw new Error(error.message);
    const created = Array.isArray(data) ? data[0] : data;
    return res.status(201).json({ ok: true, data: created || row, table });
  } catch (e) {
    return res.status(500).json({ ok: false, message: e.message });
  }
}

/** PATCH /api/admin/tips/:tier/:id */
async function updateTip(req, res) {
  try {
    if (!(await requireAdmin(req, res))) return;
    const tier = String(req.params.tier || "free").toLowerCase();
    const id = String(req.params.id || "").trim();
    const table = plantTable(tier);
    const body = req.body || {};
    const allowed = [
      "home_team_name",
      "away_team_name",
      "prediction",
      "odds",
      "confidence",
      "sport",
      "league",
      "match_date",
      "match_hour",
      "analysis",
      "ai_rationale",
      "home_goals",
      "away_goals",
      "minute",
      "home_team_logo",
      "away_team_logo",
    ];
    const patch = { updated_at: nowIso() };
    for (const k of allowed) {
      if (body[k] !== undefined) patch[k] = body[k];
    }
    const { error } = await db.from(table).eq("id", id).update(patch);
    if (error) throw new Error(error.message);
    return res.json({ ok: true, table, id, patch });
  } catch (e) {
    return res.status(500).json({ ok: false, message: e.message });
  }
}

/** Factory */
async function factoryStatus(req, res) {
  try {
    if (!(await requireAdmin(req, res))) return;
    const status = await getFactoryStatus();
    return res.json({ ok: true, ...status });
  } catch (e) {
    return res.status(500).json({ ok: false, message: e.message });
  }
}

async function factoryPower(req, res) {
  try {
    if (!(await requireAdmin(req, res))) return;
    const enabled = req.body?.enabled === true;
    const state = setFactoryEnabled(enabled);
    return res.json({ ok: true, ...state });
  } catch (e) {
    return res.status(500).json({ ok: false, message: e.message });
  }
}

/** Pausar/activar liquidación automática (ganado/perdido por API). */
async function settlePower(req, res) {
  try {
    if (!(await requireAdmin(req, res))) return;
    const enabled = req.body?.enabled === true;
    const state = setAutoSettleEnabled(enabled);
    return res.json({ ok: true, ...state });
  } catch (e) {
    return res.status(500).json({ ok: false, message: e.message });
  }
}

async function factoryRun(req, res) {
  try {
    if (!(await requireAdmin(req, res))) return;
    const result = await runFactoryCycleNow({ includeNews: true });
    return res.json({ ok: true, ...result });
  } catch (e) {
    return res.status(500).json({ ok: false, message: e.message });
  }
}

function normalizeModalButtons(raw = {}) {
  const legacyUrl = String(raw.cta_route || raw.cta_url || "").trim();
  const btn1Label =
    String(raw.btn1_label || "").trim() ||
    String(raw.cta_label || "").trim() ||
    "Entendido";
  let btn1Action = String(raw.btn1_action || "").trim().toLowerCase();
  if (btn1Action !== "close" && btn1Action !== "url") {
    btn1Action = legacyUrl ? "url" : "close";
  }
  const btn1Url =
    String(raw.btn1_url || "").trim() ||
    (btn1Action === "url" ? legacyUrl : "");
  const btn2Label = String(raw.btn2_label || "").trim();
  let btn2Action = String(raw.btn2_action || "").trim().toLowerCase();
  if (btn2Label && btn2Action !== "close" && btn2Action !== "url") {
    btn2Action = String(raw.btn2_url || "").trim() ? "url" : "close";
  }
  if (!btn2Label) btn2Action = "";
  const btn2Url = btn2Label ? String(raw.btn2_url || "").trim() : "";
  return {
    btn1_label: btn1Label,
    btn1_action: btn1Action,
    btn1_url: btn1Url,
    btn2_label: btn2Label,
    btn2_action: btn2Action,
    btn2_url: btn2Url,
  };
}

/** Modals CRUD */
async function listModals(req, res) {
  try {
    if (!(await requireAdmin(req, res))) return;
    const { data, error } = await db
      .from("app_modal_campaigns")
      .select("*")
      .order("priority", { ascending: false })
      .limit(100);
    if (error) throw new Error(error.message);
    return res.json({
      ok: true,
      data: (data || []).map((row) => ({ ...row, ...normalizeModalButtons(row) })),
    });
  } catch (e) {
    return res.status(500).json({ ok: false, message: e.message });
  }
}

async function upsertModal(req, res) {
  try {
    if (!(await requireAdmin(req, res))) return;
    const body = req.body || {};
    const id = body.id ? String(body.id) : null;
    const buttons = normalizeModalButtons(body);
    if (!buttons.btn1_label) {
      return res.status(400).json({
        ok: false,
        message: "btn1_label es obligatorio (al menos un botón)",
      });
    }
    if (buttons.btn1_action === "url" && !buttons.btn1_url) {
      return res.status(400).json({
        ok: false,
        message: "btn1_url requerido cuando btn1_action=url",
      });
    }
    if (buttons.btn2_label && buttons.btn2_action === "url" && !buttons.btn2_url) {
      return res.status(400).json({
        ok: false,
        message: "btn2_url requerido cuando btn2_action=url",
      });
    }
    const row = {
      image_url: String(body.image_url || ""),
      title: String(body.title || ""),
      body: String(body.body || ""),
      cta_label: buttons.btn1_label,
      cta_url: buttons.btn1_action === "url" ? buttons.btn1_url : "",
      cta_route:
        buttons.btn1_action === "url" && buttons.btn1_url.startsWith("/")
          ? buttons.btn1_url
          : "",
      ...buttons,
      active: body.active === true,
      starts_at: body.starts_at || null,
      ends_at: body.ends_at || null,
      priority: Number(body.priority) || 0,
      updated_at: nowIso(),
    };
    if (id) {
      const { error } = await db.from("app_modal_campaigns").eq("id", id).update(row);
      if (error) throw new Error(error.message);
      return res.json({ ok: true, id, ...row });
    }
    row.created_at = nowIso();
    const { data, error } = await db.from("app_modal_campaigns").insert(row);
    if (error) throw new Error(error.message);
    return res.status(201).json({ ok: true, data: Array.isArray(data) ? data[0] : data });
  } catch (e) {
    return res.status(500).json({ ok: false, message: e.message });
  }
}

async function deleteModal(req, res) {
  try {
    if (!(await requireAdmin(req, res))) return;
    const id = String(req.params.id || "").trim();
    const { error } = await db.from("app_modal_campaigns").eq("id", id).delete();
    if (error) throw new Error(error.message);
    return res.json({ ok: true, id });
  } catch (e) {
    return res.status(500).json({ ok: false, message: e.message });
  }
}

/** Public active modal for app (no admin). ?userId= filtra ya respondidos. */
async function activeModalPublic(req, res) {
  try {
    const now = nowIso();
    const userId = String(req.query.userId || req.query.user_id || "").trim();
    const { data, error } = await db
      .from("app_modal_campaigns")
      .select("*")
      .eq("active", true)
      .order("priority", { ascending: false })
      .limit(20);
    if (error) throw new Error(error.message);

    let dismissed = new Set();
    if (userId) {
      const { data: clicks } = await db
        .from("app_modal_clicks")
        .select("modal_id")
        .eq("user_id", userId)
        .limit(200);
      dismissed = new Set((clicks || []).map((c) => String(c.modal_id)));
    }

    const rows = (data || [])
      .filter((m) => {
        if (dismissed.has(String(m.id))) return false;
        if (m.starts_at && String(m.starts_at) > now) return false;
        if (m.ends_at && String(m.ends_at) < now) return false;
        return true;
      })
      .map((m) => ({ ...m, ...normalizeModalButtons(m) }));

    return res.json({ ok: true, data: rows[0] || null });
  } catch (e) {
    return res.status(500).json({ ok: false, message: e.message });
  }
}

/**
 * POST /api/admin/modals/:id/click
 * Registra interacción (única por usuario) y marca el modal como visto.
 * Body: { userId, buttonKey: 'btn1'|'btn2', email?, name? }
 */
async function recordModalClick(req, res) {
  try {
    const modalId = String(req.params.id || "").trim();
    const body = req.body || {};
    const userId = String(body.userId || body.user_id || "").trim();
    const buttonKey = String(body.buttonKey || body.button_key || "btn1").trim();
    if (!modalId || !userId) {
      return res.status(400).json({
        ok: false,
        message: "modal id y userId son obligatorios",
      });
    }
    if (buttonKey !== "btn1" && buttonKey !== "btn2") {
      return res.status(400).json({ ok: false, message: "buttonKey inválido" });
    }

    const { data: modals, error: modalErr } = await db
      .from("app_modal_campaigns")
      .select("*")
      .eq("id", modalId)
      .limit(1);
    if (modalErr) throw new Error(modalErr.message);
    const modal = modals?.[0];
    if (!modal) {
      return res.status(404).json({ ok: false, message: "Modal no encontrado" });
    }

    const buttons = normalizeModalButtons(modal);
    const label =
      buttonKey === "btn2" ? buttons.btn2_label : buttons.btn1_label;
    const action =
      buttonKey === "btn2" ? buttons.btn2_action : buttons.btn1_action;
    const actionUrl =
      buttonKey === "btn2" ? buttons.btn2_url : buttons.btn1_url;
    if (!label || (action !== "close" && action !== "url")) {
      return res.status(400).json({ ok: false, message: "Botón no disponible" });
    }

    const row = {
      modal_id: modalId,
      user_id: userId,
      user_email: String(body.email || body.user_email || "").trim() || null,
      user_name: String(body.name || body.user_name || "").trim().slice(0, 80) || null,
      button_key: buttonKey,
      button_label: label,
      action,
      action_url: action === "url" ? actionUrl : null,
      created_at: nowIso(),
    };

    const { error } = await db.from("app_modal_clicks").insert(row);
    if (error) {
      const msg = String(error.message || "");
      // Ya respondió: idempotente
      if (msg.toLowerCase().includes("unique") || msg.includes("duplicate")) {
        return res.json({ ok: true, already: true, action, action_url: actionUrl });
      }
      throw new Error(error.message);
    }
    return res.json({ ok: true, action, action_url: actionUrl });
  } catch (e) {
    return res.status(500).json({ ok: false, message: e.message });
  }
}

/** GET /api/admin/modals/:id/clicks — afiliación de usuarios que interactuaron */
async function listModalClicks(req, res) {
  try {
    if (!(await requireAdmin(req, res))) return;
    const modalId = String(req.params.id || "").trim();
    const { data, error } = await db
      .from("app_modal_clicks")
      .select("*")
      .eq("modal_id", modalId)
      .order("created_at", { ascending: false })
      .limit(500);
    if (error) throw new Error(error.message);
    return res.json({ ok: true, data: data || [], total: (data || []).length });
  } catch (e) {
    return res.status(500).json({ ok: false, message: e.message });
  }
}

/** News admin helpers via MatuDB plant */
async function createNews(req, res) {
  try {
    if (!(await requireAdmin(req, res))) return;
    const body = req.body || {};
    const row = {
      title: String(body.title || "").trim(),
      summary: String(body.summary || body.excerpt || "").trim(),
      content: String(body.content || "").trim(),
      url: String(body.url || "").trim(),
      image: String(body.image || body.image_url || "").trim(),
      source: String(body.source || "admin"),
      slug: String(body.slug || "").trim() || null,
      created_at: nowIso(),
      updated_at: nowIso(),
    };
    if (!row.title) return res.status(400).json({ ok: false, message: "title requerido" });
    const { data, error } = await db.from("sports_news").insert(row);
    if (error) throw new Error(error.message);
    return res.status(201).json({ ok: true, data: Array.isArray(data) ? data[0] : data });
  } catch (e) {
    return res.status(500).json({ ok: false, message: e.message });
  }
}

/** GET /api/admin/futbool/status — estado del indice de equipos/ligas */
async function futboolStatus(req, res) {
  try {
    if (!(await requireAdmin(req, res))) return;
    return res.json({ ok: true, data: getTeamsStats() });
  } catch (e) {
    return res.status(500).json({ ok: false, message: e.message });
  }
}

/** POST /api/admin/futbool/reload — reindexa equipos/ligas sin reiniciar el server */
async function futboolReload(req, res) {
  try {
    if (!(await requireAdmin(req, res))) return;
    rebuildTeamsIndex();
    clearBodyCache();
    return res.json({ ok: true, data: getTeamsStats(), reloaded: true });
  } catch (e) {
    return res.status(500).json({ ok: false, message: e.message });
  }
}

/** GET /api/admin/support-tickets?status=open */
async function listSupportTickets(req, res) {
  try {
    if (!(await requireAdmin(req, res))) return;
    const status = String(req.query.status || "").trim().toLowerCase();
    let q = db
      .from("pf_support_tickets")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(200);
    if (
      status &&
      ["open", "in_progress", "resolved", "closed"].includes(status)
    ) {
      q = q.eq("status", status);
    }
    const { data, error } = await q;
    if (error) throw new Error(error.message);
    return res.json({ ok: true, data: data || [] });
  } catch (e) {
    return res.status(500).json({ ok: false, message: e.message });
  }
}

/**
 * PATCH /api/admin/support-tickets/:id
 * body: { status?, admin_notes? }
 */
async function patchSupportTicket(req, res) {
  try {
    if (!(await requireAdmin(req, res))) return;
    const id = String(req.params.id || "").trim();
    if (!id) {
      return res.status(400).json({ ok: false, message: "id requerido" });
    }
    const status = String(req.body?.status || "").trim().toLowerCase();
    const adminNotes =
      req.body?.admin_notes !== undefined
        ? String(req.body.admin_notes || "").trim() || null
        : undefined;

    const patch = { updated_at: nowIso() };
    if (status) {
      if (!["open", "in_progress", "resolved", "closed"].includes(status)) {
        return res.status(400).json({
          ok: false,
          message: "status inválido",
        });
      }
      patch.status = status;
      if (status === "resolved" || status === "closed") {
        patch.resolved_at = nowIso();
      }
    }
    if (adminNotes !== undefined) patch.admin_notes = adminNotes;

    const { error } = await db
      .from("pf_support_tickets")
      .eq("id", id)
      .update(patch);
    if (error) throw new Error(error.message);
    return res.json({ ok: true });
  } catch (e) {
    return res.status(500).json({ ok: false, message: e.message });
  }
}

module.exports = {
  me,
  openPortal,
  validatePortal,
  closePortal,
  listVipRequests,
  decideVipRequest,
  listSupportTickets,
  patchSupportTicket,
  listUsers,
  patchUser,
  listTips,
  settleTip,
  createTip,
  updateTip,
  factoryStatus,
  factoryPower,
  settlePower,
  factoryRun,
  listModals,
  upsertModal,
  deleteModal,
  activeModalPublic,
  recordModalClick,
  listModalClicks,
  createNews,
  futboolStatus,
  futboolReload,
};
