const accountingOps = require("../accountingOps");

async function processCustomerPrompt({ businessId, userId, message, source = "admin_stub" }) {
  const parsedFields = deterministicParse(message);
  const confidenceScore = parsedFields.amount ? 7.0 : 4.5;
  const confidenceBand = accountingOps.confidenceBand(confidenceScore);
  const postingDecision = confidenceScore >= 8.5 ? "post" : confidenceScore >= 6.5 ? "ask_customer" : "back_office";
  const routingTarget = postingDecision === "post" ? null : postingDecision === "ask_customer" ? "customer" : "back_office";

  return {
    postingDecision,
    routingTarget,
    confidenceScore,
    confidenceBand,
    detectedIntent: parsedFields.amount && Number(parsedFields.amount) >= 0 ? "record_income" : "record_expense",
    parsedFields,
    matchedRule: null,
    matchedPlaybook: null,
    matchedBusinessMemory: null,
    suggestedFollowUp: routingTarget === "customer" ? "Can you confirm the payment method and counterparty?" : null,
    suggestedAccountingTreatment: {},
    aiReasoningRecordId: null,
    reviewItemId: null,
    transactionId: null,
    journalEntryId: null,
    aiProviderStatus: "not_configured",
    businessId,
    userId,
    source,
  };
}

function deterministicParse(message = "") {
  const amountMatch = String(message).match(/-?\$?([0-9]+(?:\.[0-9]{1,2})?)/);
  return {
    amount: amountMatch ? Number(amountMatch[1]) : null,
    rawMessage: message,
  };
}

module.exports = { processCustomerPrompt };
