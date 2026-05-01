ALTER TABLE accounting_review_items
ADD COLUMN IF NOT EXISTS routing_target TEXT NOT NULL DEFAULT 'back_office';

ALTER TABLE accounting_review_items
ADD COLUMN IF NOT EXISTS posting_decision TEXT;

ALTER TABLE accounting_review_items
DROP CONSTRAINT IF EXISTS accounting_review_items_routing_target_check;

ALTER TABLE accounting_review_items
ADD CONSTRAINT accounting_review_items_routing_target_check
CHECK (routing_target IN ('customer', 'back_office'));

ALTER TABLE accounting_review_items
DROP CONSTRAINT IF EXISTS accounting_review_items_posting_decision_check;

ALTER TABLE accounting_review_items
ADD CONSTRAINT accounting_review_items_posting_decision_check
CHECK (posting_decision IS NULL OR posting_decision IN ('post', 'ask_customer', 'back_office'));

CREATE INDEX IF NOT EXISTS accounting_review_items_routing_status_idx
ON accounting_review_items (routing_target, status, created_at DESC);
