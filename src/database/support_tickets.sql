-- Tickets de soporte Winquina (MatuDB)
CREATE TABLE IF NOT EXISTS pf_support_tickets (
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
);

CREATE INDEX IF NOT EXISTS idx_pf_support_tickets_user_created
  ON pf_support_tickets (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_pf_support_tickets_status_created
  ON pf_support_tickets (status, created_at DESC);
