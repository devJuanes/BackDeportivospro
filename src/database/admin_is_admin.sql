-- Campo admin en pf_users (idempotente).
-- Activar un admin:
--   UPDATE pf_users SET is_admin = TRUE WHERE email = 'tu@correo.com';

ALTER TABLE IF EXISTS pf_users
  ADD COLUMN IF NOT EXISTS is_admin BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE IF EXISTS pf_users
  ADD COLUMN IF NOT EXISTS coins_balance INT NOT NULL DEFAULT 100;

ALTER TABLE IF EXISTS pf_users
  ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_pf_users_is_admin ON pf_users (is_admin)
  WHERE is_admin = TRUE;
