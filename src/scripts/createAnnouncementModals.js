/**
 * Extiende app_modal_campaigns (1–2 botones: close|url),
 * crea app_modal_clicks y siembra un modal de ejemplo activo.
 *
 * Uso: node src/scripts/createAnnouncementModals.js
 */
require("dotenv").config();
const { executeRawSql, db } = require("../config/database");

async function run(sql) {
  try {
    await executeRawSql(sql);
    console.log("OK:", sql.slice(0, 72).replace(/\s+/g, " "), "…");
  } catch (e) {
    const msg = String(e.message || e);
    if (msg.includes("already exists") || msg.includes("duplicate")) {
      console.log("SKIP:", msg.slice(0, 120));
      return;
    }
    throw e;
  }
}

async function main() {
  const statements = [
    `CREATE TABLE IF NOT EXISTS app_modal_campaigns (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      image_url TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL DEFAULT '',
      cta_label TEXT NOT NULL DEFAULT '',
      cta_url TEXT NOT NULL DEFAULT '',
      cta_route TEXT NOT NULL DEFAULT '',
      active BOOLEAN NOT NULL DEFAULT FALSE,
      starts_at TIMESTAMPTZ,
      ends_at TIMESTAMPTZ,
      priority INT NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `ALTER TABLE IF EXISTS app_modal_campaigns
      ADD COLUMN IF NOT EXISTS btn1_label TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE IF EXISTS app_modal_campaigns
      ADD COLUMN IF NOT EXISTS btn1_action TEXT NOT NULL DEFAULT 'close'`,
    `ALTER TABLE IF EXISTS app_modal_campaigns
      ADD COLUMN IF NOT EXISTS btn1_url TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE IF EXISTS app_modal_campaigns
      ADD COLUMN IF NOT EXISTS btn2_label TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE IF EXISTS app_modal_campaigns
      ADD COLUMN IF NOT EXISTS btn2_action TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE IF EXISTS app_modal_campaigns
      ADD COLUMN IF NOT EXISTS btn2_url TEXT NOT NULL DEFAULT ''`,
    `CREATE INDEX IF NOT EXISTS idx_app_modal_campaigns_active_window
      ON app_modal_campaigns (active, starts_at, ends_at DESC)`,
    `CREATE TABLE IF NOT EXISTS app_modal_clicks (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      modal_id UUID NOT NULL,
      user_id TEXT NOT NULL,
      user_email TEXT,
      user_name TEXT,
      button_key TEXT NOT NULL
        CHECK (button_key IN ('btn1', 'btn2')),
      button_label TEXT,
      action TEXT NOT NULL
        CHECK (action IN ('close', 'url')),
      action_url TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (modal_id, user_id)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_app_modal_clicks_modal_created
      ON app_modal_clicks (modal_id, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_app_modal_clicks_user
      ON app_modal_clicks (user_id, created_at DESC)`,
  ];

  for (const sql of statements) {
    await run(sql);
  }

  // Migrar filas viejas: cta_* → btn1_* si btn1_label vacío
  try {
    await executeRawSql(`
      UPDATE app_modal_campaigns
      SET
        btn1_label = CASE
          WHEN COALESCE(btn1_label, '') = '' THEN COALESCE(cta_label, 'Entendido')
          ELSE btn1_label
        END,
        btn1_action = CASE
          WHEN COALESCE(btn1_label, '') <> '' THEN btn1_action
          WHEN COALESCE(cta_route, '') <> '' OR COALESCE(cta_url, '') <> '' THEN 'url'
          ELSE 'close'
        END,
        btn1_url = CASE
          WHEN COALESCE(btn1_url, '') <> '' THEN btn1_url
          WHEN COALESCE(cta_route, '') <> '' THEN cta_route
          ELSE COALESCE(cta_url, '')
        END
      WHERE COALESCE(btn1_label, '') = ''
    `);
    console.log("OK: backfill btn1 desde cta_*");
  } catch (e) {
    console.log("SKIP backfill:", String(e.message || e).slice(0, 120));
  }

  // Seed ejemplo si no existe
  const slugTitle = "Novedad Winquina · VIP";
  const { data: existing } = await db
    .from("app_modal_campaigns")
    .select("id")
    .eq("title", slugTitle)
    .limit(1);

  if (existing && existing.length) {
    console.log("Seed ya existe:", existing[0].id);
  } else {
    const now = new Date().toISOString();
    const row = {
      image_url:
        "https://images.unsplash.com/photo-1574629810360-7efbbe195018?auto=format&fit=crop&w=900&q=80",
      title: slugTitle,
      body:
        "Activa VIP y desbloquea picks premium del día, sin anuncios del plan free y sin gastar monedas en esos tips. Elige semanal o mensual con acceso inmediato.",
      cta_label: "Ver planes VIP",
      cta_url: "",
      cta_route: "/vip",
      btn1_label: "Ahora no",
      btn1_action: "close",
      btn1_url: "",
      btn2_label: "Ver planes VIP",
      btn2_action: "url",
      btn2_url: "/vip",
      active: true,
      starts_at: null,
      ends_at: null,
      priority: 10,
      created_at: now,
      updated_at: now,
    };
    const { data, error } = await db.from("app_modal_campaigns").insert(row);
    if (error) throw new Error(error.message);
    const inserted = Array.isArray(data) ? data[0] : data;
    console.log("Seed insertado:", inserted?.id || "(ok)");
  }

  console.log("app_modal_campaigns + app_modal_clicks listos");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
