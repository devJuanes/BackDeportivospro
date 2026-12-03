/**
 * Tokens de ruta admin por sesión (no path fijo).
 * Memoria de proceso + TTL; el JWT admin sigue siendo obligatorio en cada request.
 */
const crypto = require("crypto");

const TTL_MS = Math.max(
  30 * 60 * 1000,
  Number(process.env.ADMIN_PORTAL_TTL_MS || 8 * 60 * 60 * 1000) || 8 * 60 * 60 * 1000,
);

/** @type {Map<string, { userId: string, email: string, expiresAt: number }>} */
const sessions = new Map();

function prune() {
  const now = Date.now();
  for (const [token, row] of sessions) {
    if (!row || row.expiresAt <= now) sessions.delete(token);
  }
}

function mintPortalToken({ userId, email }) {
  prune();
  const token = crypto.randomBytes(24).toString("hex");
  const expiresAt = Date.now() + TTL_MS;
  sessions.set(token, {
    userId: String(userId || ""),
    email: String(email || "").trim().toLowerCase(),
    expiresAt,
  });
  return { token, expiresAt: new Date(expiresAt).toISOString(), ttlMs: TTL_MS };
}

function peekPortalToken(token) {
  prune();
  const key = String(token || "").trim();
  if (!key) return null;
  const row = sessions.get(key);
  if (!row || row.expiresAt <= Date.now()) {
    sessions.delete(key);
    return null;
  }
  return row;
}

function revokePortalToken(token) {
  sessions.delete(String(token || "").trim());
}

function revokeUserPortals(userId) {
  const uid = String(userId || "");
  for (const [token, row] of sessions) {
    if (row?.userId === uid) sessions.delete(token);
  }
}

module.exports = {
  mintPortalToken,
  peekPortalToken,
  revokePortalToken,
  revokeUserPortals,
  TTL_MS,
};
