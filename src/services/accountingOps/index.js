const REVIEW_STATUSES = [
  "new",
  "assigned",
  "needs_customer_clarification",
  "clarification_sent",
  "waiting_on_customer",
  "customer_replied",
  "ready_to_post",
  "posted",
  "resolved",
  "escalated",
  "ignored",
  "pending_lead_approval",
];

const PRIORITIES = ["low", "normal", "high", "urgent"];

const RISK_REASONS = [
  "low_confidence",
  "missing_payment_method",
  "revenue_vs_deposit",
  "loan_vs_income",
  "owner_contribution_vs_revenue",
  "asset_vs_expense",
  "personal_vs_business",
  "duplicate_possible",
  "unclear_counterparty",
  "mixed_transaction",
  "high_value_unusual",
  "missing_date",
  "missing_amount",
  "payroll_or_tax",
  "gift_card_or_deferred_revenue",
  "loan_payment_split_missing",
];

const HIGH_RISK_REASONS = [
  "loan_vs_income",
  "owner_contribution_vs_revenue",
  "payroll_or_tax",
  "gift_card_or_deferred_revenue",
  "loan_payment_split_missing",
  "high_value_unusual",
  "mixed_transaction",
];

const INTERVENTION_TYPES = [
  "approved_kyakya_suggestion",
  "edited_category",
  "changed_accounting_treatment",
  "sent_customer_clarification",
  "posted_journal_entry",
  "created_business_rule",
  "suggested_industry_rule",
  "escalated",
  "resolved_without_posting",
  "ignored",
  "requested_lead_approval",
  "approved_by_accounting_lead",
];

function confidenceBand(score) {
  const numeric = Number(score);
  if (!Number.isFinite(numeric) || numeric < 0 || numeric > 10) {
    const error = new Error("confidence_score must be between 0.0 and 10.0");
    error.statusCode = 400;
    throw error;
  }
  if (numeric >= 8.5) return "high";
  if (numeric >= 6.5) return "medium";
  return "low";
}

function normalizeRiskReasons(reasons = []) {
  const values = Array.isArray(reasons) ? reasons : [reasons];
  return values.map(String).filter((reason) => RISK_REASONS.includes(reason));
}

function isHighRiskReview(review = {}, { assetExpenseThreshold = 1000 } = {}) {
  const reasons = normalizeRiskReasons(review.risk_reasons || review.riskReasons || []);
  if (reasons.some((reason) => HIGH_RISK_REASONS.includes(reason))) return true;
  const amount = Number(review.amount || review.parsed_fields?.amount || review.parsedFields?.amount || 0);
  return reasons.includes("asset_vs_expense") && Math.abs(amount) >= assetExpenseThreshold;
}

module.exports = {
  REVIEW_STATUSES,
  PRIORITIES,
  RISK_REASONS,
  HIGH_RISK_REASONS,
  INTERVENTION_TYPES,
  confidenceBand,
  normalizeRiskReasons,
  isHighRiskReview,
};
