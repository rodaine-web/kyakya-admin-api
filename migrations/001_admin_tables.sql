CREATE TABLE IF NOT EXISTS admin_users (
  id SERIAL PRIMARY KEY,
  user_id INTEGER REFERENCES users(id),
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT,
  name TEXT,
  role TEXT NOT NULL CHECK (role IN (
    'super_admin',
    'founder_admin',
    'accounting_lead',
    'bookkeeper',
    'support_admin',
    'billing_admin',
    'engineering_admin',
    'qa_admin',
    'read_only_admin'
  )),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'invited', 'disabled')),
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW(),
  last_login_at TIMESTAMP
);

CREATE TABLE IF NOT EXISTS admin_audit_logs (
  id SERIAL PRIMARY KEY,
  actor_admin_id INTEGER REFERENCES admin_users(id),
  actor_email TEXT,
  actor_role TEXT,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT,
  business_id INTEGER REFERENCES businesses(id),
  before_value JSONB,
  after_value JSONB,
  reason TEXT,
  ip_address TEXT,
  user_agent TEXT,
  created_at TIMESTAMP DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS admin_audit_logs_business_created_at_idx
ON admin_audit_logs (business_id, created_at DESC);

CREATE INDEX IF NOT EXISTS admin_audit_logs_actor_created_at_idx
ON admin_audit_logs (actor_admin_id, created_at DESC);

CREATE OR REPLACE FUNCTION prevent_admin_audit_log_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'admin_audit_logs is append-only';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS admin_audit_logs_no_update ON admin_audit_logs;
CREATE TRIGGER admin_audit_logs_no_update
BEFORE UPDATE ON admin_audit_logs
FOR EACH ROW EXECUTE FUNCTION prevent_admin_audit_log_mutation();

DROP TRIGGER IF EXISTS admin_audit_logs_no_delete ON admin_audit_logs;
CREATE TRIGGER admin_audit_logs_no_delete
BEFORE DELETE ON admin_audit_logs
FOR EACH ROW EXECUTE FUNCTION prevent_admin_audit_log_mutation();

CREATE TABLE IF NOT EXISTS admin_notes (
  id SERIAL PRIMARY KEY,
  business_id INTEGER NOT NULL REFERENCES businesses(id),
  admin_id INTEGER NOT NULL REFERENCES admin_users(id),
  note TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'internal',
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS admin_notes_business_created_at_idx
ON admin_notes (business_id, created_at DESC);

CREATE TABLE IF NOT EXISTS admin_journal_entries (
  id SERIAL PRIMARY KEY,
  business_id INTEGER NOT NULL REFERENCES businesses(id),
  transaction_id INTEGER NOT NULL UNIQUE REFERENCES transactions(id),
  status TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'reversed')),
  reversed_by_transaction_id INTEGER REFERENCES transactions(id),
  created_by_admin_id INTEGER REFERENCES admin_users(id),
  reversed_by_admin_id INTEGER REFERENCES admin_users(id),
  reason TEXT NOT NULL,
  reversal_reason TEXT,
  created_at TIMESTAMP DEFAULT NOW(),
  reversed_at TIMESTAMP
);

CREATE INDEX IF NOT EXISTS admin_journal_entries_business_created_at_idx
ON admin_journal_entries (business_id, created_at DESC);

CREATE TABLE IF NOT EXISTS classification_rules (
  id SERIAL PRIMARY KEY,
  scope TEXT NOT NULL DEFAULT 'global' CHECK (scope IN ('global', 'industry', 'business')),
  industry TEXT,
  business_id INTEGER REFERENCES businesses(id),
  condition JSONB NOT NULL DEFAULT '{}'::jsonb,
  action JSONB NOT NULL DEFAULT '{}'::jsonb,
  priority INTEGER NOT NULL DEFAULT 100,
  enabled BOOLEAN NOT NULL DEFAULT true,
  created_by INTEGER REFERENCES admin_users(id),
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS data_quality_issues (
  id SERIAL PRIMARY KEY,
  business_id INTEGER REFERENCES businesses(id),
  issue_key TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'warning',
  status TEXT NOT NULL DEFAULT 'open',
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  detected_at TIMESTAMP DEFAULT NOW(),
  resolved_at TIMESTAMP
);
