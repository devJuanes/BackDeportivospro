require("dotenv").config();
const { executeRawSql } = require("../config/database");

async function main() {
  const statements = [
    `CREATE TABLE IF NOT EXISTS pf_support_tickets (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id TEXT NOT NULL,
      user_email TEXT,
      user_name TEXT,
      category TEXT NOT NULL DEFAULT 'otro'
        CHECK (category IN ('cuenta', 'pronosticos', 'vip', 'pagos', 'comunidad', 'otro')),
      subject TEXT NOT NULL,
      body TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open'
        CHECK (status IN ('open', 'in_progress', 'resolved', 'closed')),
      admin_notes TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      resolved_at TIMESTAMPTZ
    )`,
    `CREATE INDEX IF NOT EXISTS idx_pf_support_tickets_user_created
      ON pf_support_tickets (user_id, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_pf_support_tickets_status_created
      ON pf_support_tickets (status, created_at DESC)`,
  ];

  for (const sql of statements) {
    try {
      await executeRawSql(sql);
      console.log("OK:", sql.slice(0, 60).replace(/\s+/g, " "), "…");
    } catch (e) {
      const msg = String(e.message || e);
      if (
        msg.includes("already exists") ||
        msg.includes("duplicate")
      ) {
        console.log("SKIP (exists):", msg);
        continue;
      }
      console.error("FAIL:", msg);
      process.exitCode = 1;
      return;
    }
  }
  console.log("pf_support_tickets lista en MatuDB");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
