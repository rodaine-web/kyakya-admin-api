UPDATE admin_users
SET role = 'accounting_lead'
WHERE role = 'accounting_admin';

DO $$
DECLARE
  constraint_name TEXT;
BEGIN
  SELECT conname INTO constraint_name
  FROM pg_constraint
  WHERE conrelid = 'admin_users'::regclass
    AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%role%';

  IF constraint_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE admin_users DROP CONSTRAINT %I', constraint_name);
  END IF;
END;
$$;

ALTER TABLE admin_users
ADD CONSTRAINT admin_users_role_check CHECK (role IN (
  'super_admin',
  'founder_admin',
  'accounting_lead',
  'bookkeeper',
  'support_admin',
  'billing_admin',
  'engineering_admin',
  'qa_admin',
  'read_only_admin'
));

CREATE TABLE IF NOT EXISTS accounting_review_items (
  id SERIAL PRIMARY KEY,
  business_id INTEGER NOT NULL REFERENCES businesses(id),
  user_id INTEGER REFERENCES users(id),
  source_chat_message_id INTEGER,
  source_transaction_id INTEGER REFERENCES transactions(id),
  original_message TEXT,
  detected_intent TEXT,
  parsed_fields JSONB NOT NULL DEFAULT '{}'::jsonb,
  suggested_accounting_treatment JSONB NOT NULL DEFAULT '{}'::jsonb,
  suggested_journal_entry JSONB NOT NULL DEFAULT '{}'::jsonb,
  confidence_score NUMERIC(3,1) CHECK (confidence_score >= 0.0 AND confidence_score <= 10.0),
  confidence_band TEXT CHECK (confidence_band IN ('high', 'medium', 'low')),
  matched_rule_key TEXT,
  matched_playbook_key TEXT,
  missing_fields JSONB NOT NULL DEFAULT '[]'::jsonb,
  ambiguity_flags JSONB NOT NULL DEFAULT '[]'::jsonb,
  risk_reasons JSONB NOT NULL DEFAULT '[]'::jsonb,
  suggested_follow_up TEXT,
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN (
    'new',
    'assigned',
    'needs_customer_clarification',
    'clarification_sent',
    'waiting_on_customer',
    'customer_replied',
    'ready_to_post',
    'posted',
    'resolved',
    'escalated',
    'ignored',
    'pending_lead_approval'
  )),
  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  assigned_admin_id INTEGER REFERENCES admin_users(id),
  requires_lead_approval BOOLEAN NOT NULL DEFAULT false,
  approved_by_admin_id INTEGER REFERENCES admin_users(id),
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW(),
  resolved_at TIMESTAMP
);

CREATE INDEX IF NOT EXISTS accounting_review_items_business_status_idx
ON accounting_review_items (business_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS accounting_review_items_assigned_status_idx
ON accounting_review_items (assigned_admin_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS bookkeeper_interventions (
  id SERIAL PRIMARY KEY,
  review_item_id INTEGER REFERENCES accounting_review_items(id),
  business_id INTEGER NOT NULL REFERENCES businesses(id),
  admin_id INTEGER REFERENCES admin_users(id),
  admin_role TEXT,
  intervention_type TEXT NOT NULL CHECK (intervention_type IN (
    'approved_kyakya_suggestion',
    'edited_category',
    'changed_accounting_treatment',
    'sent_customer_clarification',
    'posted_journal_entry',
    'created_business_rule',
    'suggested_industry_rule',
    'escalated',
    'resolved_without_posting',
    'ignored',
    'requested_lead_approval',
    'approved_by_accounting_lead'
  )),
  kyakya_suggestion JSONB NOT NULL DEFAULT '{}'::jsonb,
  human_decision JSONB NOT NULL DEFAULT '{}'::jsonb,
  reason TEXT NOT NULL,
  training_outcome TEXT,
  posted_transaction_id INTEGER REFERENCES transactions(id),
  posted_journal_id INTEGER REFERENCES transactions(id),
  created_rule_id INTEGER,
  created_at TIMESTAMP DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS bookkeeper_interventions_review_created_at_idx
ON bookkeeper_interventions (review_item_id, created_at DESC);

CREATE TABLE IF NOT EXISTS customer_clarification_requests (
  id SERIAL PRIMARY KEY,
  review_item_id INTEGER REFERENCES accounting_review_items(id),
  business_id INTEGER NOT NULL REFERENCES businesses(id),
  customer_user_id INTEGER REFERENCES users(id),
  drafted_question TEXT NOT NULL,
  final_question TEXT,
  sent_by_admin_id INTEGER REFERENCES admin_users(id),
  status TEXT NOT NULL DEFAULT 'draft',
  customer_response TEXT,
  sent_at TIMESTAMP,
  responded_at TIMESTAMP,
  created_at TIMESTAMP DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS customer_clarification_requests_review_idx
ON customer_clarification_requests (review_item_id, created_at DESC);

CREATE TABLE IF NOT EXISTS business_memory_rules (
  id SERIAL PRIMARY KEY,
  business_id INTEGER NOT NULL REFERENCES businesses(id),
  rule_name TEXT NOT NULL,
  trigger_type TEXT NOT NULL,
  trigger_value TEXT NOT NULL,
  accounting_treatment JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_from_review_item_id INTEGER REFERENCES accounting_review_items(id),
  created_by_admin_id INTEGER REFERENCES admin_users(id),
  status TEXT NOT NULL DEFAULT 'suggested',
  times_used INTEGER NOT NULL DEFAULT 0,
  last_used_at TIMESTAMP,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS business_memory_rules_business_status_idx
ON business_memory_rules (business_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS industry_playbook_suggestions (
  id SERIAL PRIMARY KEY,
  industry TEXT NOT NULL,
  suggested_rule_name TEXT NOT NULL,
  suggested_rule JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_from_review_item_id INTEGER REFERENCES accounting_review_items(id),
  suggested_by_admin_id INTEGER REFERENCES admin_users(id),
  status TEXT NOT NULL DEFAULT 'suggested',
  reviewed_by_admin_id INTEGER REFERENCES admin_users(id),
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS industry_playbook_suggestions_industry_status_idx
ON industry_playbook_suggestions (industry, status, created_at DESC);

CREATE TABLE IF NOT EXISTS internal_kyakya_chats (
  id SERIAL PRIMARY KEY,
  admin_id INTEGER REFERENCES admin_users(id),
  review_item_id INTEGER REFERENCES accounting_review_items(id),
  business_id INTEGER REFERENCES businesses(id),
  message_role TEXT NOT NULL CHECK (message_role IN ('admin', 'assistant', 'system')),
  message TEXT NOT NULL,
  context JSONB,
  created_at TIMESTAMP DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS internal_kyakya_chats_admin_created_at_idx
ON internal_kyakya_chats (admin_id, created_at DESC);
