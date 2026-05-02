CREATE TABLE IF NOT EXISTS ai_reasoning_records (
  id SERIAL PRIMARY KEY,
  business_id INTEGER NOT NULL REFERENCES businesses(id),
  user_id INTEGER REFERENCES users(id),
  source_chat_message_id INTEGER REFERENCES chat_messages(id),
  source_transaction_id INTEGER REFERENCES transactions(id),
  original_message TEXT,
  detected_intent TEXT,
  parsed_fields JSONB NOT NULL DEFAULT '{}'::jsonb,
  confidence_score NUMERIC(3,1) CHECK (confidence_score >= 0.0 AND confidence_score <= 10.0),
  confidence_band TEXT CHECK (confidence_band IN ('high', 'medium', 'low')),
  posting_decision TEXT CHECK (posting_decision IS NULL OR posting_decision IN ('post', 'ask_customer', 'back_office')),
  routing_target TEXT CHECK (routing_target IS NULL OR routing_target IN ('customer', 'back_office')),
  matched_rule_key TEXT,
  matched_playbook_key TEXT,
  matched_business_memory JSONB,
  risk_reasons JSONB NOT NULL DEFAULT '[]'::jsonb,
  suggested_follow_up TEXT,
  suggested_accounting_treatment JSONB NOT NULL DEFAULT '{}'::jsonb,
  ai_provider_status TEXT,
  created_at TIMESTAMP DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ai_reasoning_records_business_created_at_idx
ON ai_reasoning_records (business_id, created_at DESC);

CREATE INDEX IF NOT EXISTS ai_reasoning_records_source_chat_message_idx
ON ai_reasoning_records (source_chat_message_id);
