require("dotenv").config();

const { Pool } = require("pg");

const REQUIRED_COLUMNS = {
  users: ["id", "email"],
  businesses: ["id", "name"],
  subscriptions: ["business_id", "plan", "status", "billing_cycle"],
  transactions: ["id", "business_id", "amount", "created_at", "deleted_at", "needs_followup"],
  ledger_entries: ["id", "business_id", "transaction_id", "account_id", "debit", "credit", "created_at"],
  chart_of_accounts: ["id", "business_id", "name", "type"],
  admin_users: ["id", "email", "password_hash", "role", "status"],
  admin_audit_logs: ["id", "actor_admin_id", "action", "target_type", "created_at"],
  accounting_review_items: ["id", "business_id", "confidence_score", "confidence_band", "routing_target", "posting_decision", "status", "priority"],
  ai_reasoning_records: ["id", "business_id", "source_chat_message_id", "original_message", "detected_intent", "confidence_score", "confidence_band", "posting_decision", "routing_target"],
  bookkeeper_interventions: ["id", "review_item_id", "business_id", "admin_id", "intervention_type", "reason"],
  customer_clarification_requests: ["id", "review_item_id", "business_id", "drafted_question", "status"],
  business_memory_rules: ["id", "business_id", "rule_name", "trigger_type", "trigger_value", "status"],
  industry_playbook_suggestions: ["id", "industry", "suggested_rule_name", "suggested_rule", "status"],
  internal_kyakya_chats: ["id", "admin_id", "message_role", "message", "created_at"],
};

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required");

  const pool = new Pool({ connectionString: databaseUrl });
  try {
    const missing = [];
    for (const [table, columns] of Object.entries(REQUIRED_COLUMNS)) {
      const result = await pool.query(
        `
        SELECT column_name
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = $1;
        `,
        [table]
      );
      const present = new Set(result.rows.map((row) => row.column_name));
      if (!present.size) {
        missing.push(`${table}: missing table`);
        continue;
      }
      for (const column of columns) {
        if (!present.has(column)) missing.push(`${table}.${column}`);
      }
    }

    if (missing.length) {
      throw new Error(`schema check failed: ${missing.join(", ")}`);
    }
    console.log("schema check passed");
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error(error.message || error);
  process.exitCode = 1;
});
