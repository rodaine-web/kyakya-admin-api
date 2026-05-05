process.env.ADMIN_JWT_SECRET = "test-admin-secret";
process.env.DATABASE_URL = "postgres://localhost/test";
process.env.CORS_ORIGIN = "http://localhost:5173";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const httpMocks = require("node-mocks-http");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcrypt");
const { createApp } = require("../src/app");
const accounting = require("../src/services/accounting");
const reports = require("../src/services/reports");
const { ALL_PERMISSIONS, hasPermission } = require("../src/services/permissions");
const accountingOps = require("../src/services/accountingOps");

function token(role = "super_admin") {
  const roleIds = {
    super_admin: 1,
    founder_admin: 2,
    accounting_lead: 3,
    bookkeeper: 4,
    support_admin: 5,
    billing_admin: 6,
    engineering_admin: 7,
    qa_admin: 8,
    read_only_admin: 9,
  };
  return jwt.sign(
    { kind: "admin", adminId: roleIds[role] || 1, email: `${role}@kyakya.local`, role, name: role },
    process.env.ADMIN_JWT_SECRET
  );
}

function roleForAdminId(id) {
  return {
    1: "super_admin",
    2: "founder_admin",
    3: "accounting_lead",
    4: "bookkeeper",
    5: "support_admin",
    6: "billing_admin",
    7: "engineering_admin",
    8: "qa_admin",
    9: "read_only_admin",
  }[Number(id)] || "super_admin";
}

async function request(app, method, url, { token: authToken, body, headers = {} } = {}) {
  const req = httpMocks.createRequest({
    method,
    url,
    headers: {
      ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    body,
  });
  const res = httpMocks.createResponse({ eventEmitter: EventEmitter });
  await new Promise((resolve, reject) => {
    res.on("end", resolve);
    res.on("error", reject);
    app.handle(req, res, reject);
  });
  return {
    status: res.statusCode,
    body: res._getJSONData(),
    headers: res._getHeaders(),
  };
}

function errorMessage(body) {
  return typeof body.error === "string" ? body.error : body.error?.message;
}

function assertNoUnsafeJson(value) {
  if (typeof value === "number") {
    assert.ok(Number.isFinite(value), "JSON number should be finite");
    return;
  }
  if (typeof value === "string") {
    assert.ok(!/\b(?:NaN|Infinity|undefined)\b/.test(value), `unsafe display token: ${value}`);
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const nested of Array.isArray(value) ? value : Object.values(value)) {
    assertNoUnsafeJson(nested);
  }
}

function mockDb(handler = () => ({ rows: [] }), options = {}) {
  const calls = [];
  function adminRow(id) {
    const role = roleForAdminId(id);
    return { id: Number(id) || 1, email: `${role}@kyakya.local`, role, status: "active", name: "Admin" };
  }
  return {
    calls,
    async query(sql, params = []) {
      calls.push({ sql: String(sql), params });
      if (!options.strictAdminLookup && String(sql).includes("FROM admin_users") && String(sql).includes("WHERE id = $1")) {
        return { rows: [adminRow(params[0])] };
      }
      const result = await handler(String(sql), params);
      if (!options.strictAdminLookup && String(sql).includes("FROM admin_users") && (!result.rows || result.rows.length === 0)) {
        return { rows: [adminRow(params[0])] };
      }
      return result;
    },
    async transaction(work) {
      const client = {
        async query(sql, params = []) {
          calls.push({ sql: String(sql), params, tx: true });
          if (!options.strictAdminLookup && String(sql).includes("FROM admin_users") && String(sql).includes("WHERE id = $1")) {
            return { rows: [adminRow(params[0])] };
          }
          if (String(sql).includes("INSERT INTO transactions")) return { rows: [{ id: 999, business_id: params[0], intent: "journal_entry" }] };
          if (String(sql).includes("INSERT INTO ledger_entries")) return { rows: [{ id: calls.length, business_id: params[0], transaction_id: params[1], account_id: params[2], debit: params[3], credit: params[4] }] };
          if (String(sql).includes("INSERT INTO admin_journal_entries")) return { rows: [{ id: calls.length, business_id: params[0], transaction_id: params[1], status: "posted" }] };
          return handler(String(sql), params);
        },
      };
      return work(client);
    },
  };
}

test("admin auth required", async () => {
  const db = mockDb();
  const app = createApp({ db });
  const response = await request(app, "GET", "/admin/summary");
  assert.equal(response.status, 401);
});

test("normal user token cannot access admin routes", async () => {
  const db = mockDb();
  const userToken = jwt.sign({ user_id: 1, email: "customer@example.com" }, process.env.ADMIN_JWT_SECRET);
  const app = createApp({ db });
  const response = await request(app, "GET", "/admin/summary", { token: userToken });
  assert.equal(response.status, 403);
});

test("inactive admin token is rejected after database lookup", async () => {
  const db = mockDb((sql) => {
    if (sql.includes("FROM admin_users") && sql.includes("WHERE id = $1")) return { rows: [] };
    return { rows: [] };
  }, { strictAdminLookup: true });
  const app = createApp({ db });
  const response = await request(app, "GET", "/admin/summary", { token: token() });
  assert.equal(response.status, 403);
  assert.equal(errorMessage(response.body), "admin account inactive");
});

test("GET /admin/me returns Lovable admin identity contract", async () => {
  const db = mockDb();
  const app = createApp({ db });
  const response = await request(app, "GET", "/admin/me", { token: token("accounting_lead") });
  assert.equal(response.status, 200);
  assert.equal(response.body.data.id, "admin_3");
  assert.equal(response.body.data.role, "accounting_lead");
  assert.ok(response.body.data.permissions.includes("accounting_reviews:post"));
  assert.ok(response.body.meta.requestId);
});

test("GET /admin/me returns 401 without admin auth", async () => {
  const db = mockDb();
  const app = createApp({ db });
  const response = await request(app, "GET", "/admin/me");
  assert.equal(response.status, 401);
  assert.equal(errorMessage(response.body), "admin auth required");
  assert.ok(response.headers["x-request-id"]);
  assert.equal(response.body.meta.requestId, response.headers["x-request-id"]);
});

test("role permissions work", async () => {
  const db = mockDb();
  const app = createApp({ db });
  const response = await request(app, "POST", "/admin/businesses/1/journal-entries", { token: token("read_only_admin"), body: { reason: "test", lines: [] } });
  assert.equal(response.status, 403);
});

test("super_admin has all permissions", () => {
  assert.ok(ALL_PERMISSIONS.length > 20);
  assert.ok(ALL_PERMISSIONS.every((permission) => hasPermission("super_admin", permission)));
});

test("new Admin Hub role restrictions are enforced", async () => {
  assert.equal(hasPermission("accounting_lead", "accounting_reviews:approve_high_risk"), true);
  assert.equal(hasPermission("bookkeeper", "accounting_reviews:resolve"), true);
  assert.equal(hasPermission("bookkeeper", "accounting_reviews:approve_high_risk"), false);
  assert.equal(hasPermission("bookkeeper", "journal_entries:reverse"), false);
  assert.equal(hasPermission("support_admin", "accounting_reviews:post"), false);
  assert.equal(hasPermission("billing_admin", "journal_entries:create"), false);
  assert.equal(hasPermission("read_only_admin", "journal_entries:create"), false);

  const db = mockDb();
  const app = createApp({ db });
  const supportPost = await request(app, "POST", "/admin/businesses/1/journal-entries", { token: token("support_admin"), body: { reason: "nope", lines: [] } });
  const billingPost = await request(app, "POST", "/admin/businesses/1/journal-entries", { token: token("billing_admin"), body: { reason: "nope", lines: [] } });
  const bookkeeperReverse = await request(app, "POST", "/admin/businesses/1/journal-entries/999/reverse", { token: token("bookkeeper"), body: { reason: "nope" } });
  assert.equal(supportPost.status, 403);
  assert.equal(billingPost.status, 403);
  assert.equal(bookkeeperReverse.status, 403);
});

test("Accounting Ops confidence and high-risk helpers work", () => {
  assert.equal(accountingOps.confidenceBand(9), "high");
  assert.equal(accountingOps.confidenceBand(7), "medium");
  assert.equal(accountingOps.confidenceBand(4), "low");
  assert.equal(accountingOps.isHighRiskReview({ risk_reasons: ["loan_vs_income"] }), true);
  assert.equal(accountingOps.isHighRiskReview({ risk_reasons: ["asset_vs_expense"], parsed_fields: { amount: 1200 } }), true);
  assert.equal(accountingOps.isHighRiskReview({ risk_reasons: ["asset_vs_expense"], parsed_fields: { amount: 100 } }), false);
  assert.throws(() => accountingOps.confidenceBand(11), /between 0.0 and 10.0/);
});

test("Accounting Ops summary returns workload metrics", async () => {
  const db = mockDb((sql) => {
    if (sql.includes("COUNT(*) FILTER")) {
      return { rows: [{ assigned_to_me: 1, new_reviews: 2, low_confidence_items: 3, waiting_on_customer: 4, ready_to_post: 5, posted_today: 6, escalated_items: 7, pending_lead_approval: 8 }] };
    }
    if (sql.includes("AVG(confidence_score)")) return { rows: [{ average: "7.5" }] };
    if (sql.includes("AVG(EXTRACT")) return { rows: [{ seconds: "120" }] };
    if (sql.includes("jsonb_array_elements_text")) return { rows: [{ reason: "low_confidence", count: 3 }] };
    if (sql.includes("FROM bookkeeper_interventions")) return { rows: [{ id: 1, intervention_type: "edited_category" }] };
    return { rows: [] };
  });
  const app = createApp({ db });
  const response = await request(app, "GET", "/admin/accounting-ops/summary", { token: token("accounting_lead") });
  assert.equal(response.status, 200);
  assert.equal(response.body.assignedToMe, 1);
  assert.equal(response.body.averageKyakyaConfidence, 7.5);
  assert.equal(response.body.topReviewReasons[0].reason, "low_confidence");
});

test("Accounting Ops reviews are paginated and filter low confidence", async () => {
  const db = mockDb((sql, params) => {
    assert.match(sql, /FROM accounting_review_items/);
    assert.match(sql, /confidence_band = \$2/);
    assert.deepEqual(params, ["back_office", "low", 25, 0]);
    return { rows: [{ id: 1, business_id: 1, confidence_band: "low", total_count: 1 }] };
  });
  const app = createApp({ db });
  const response = await request(app, "GET", "/admin/accounting-ops/low-confidence", { token: token("bookkeeper") });
  assert.equal(response.status, 200);
  assert.equal(response.body.total, 1);
  assert.equal(response.body.data[0].routingTarget, "back_office");
});

test("Accounting Ops excludes customer-routed items through routing target filter", async () => {
  const db = mockDb((sql, params) => {
    assert.match(sql, /COALESCE\(routing_target, 'back_office'\) = \$1/);
    assert.equal(params[0], "back_office");
    return { rows: [] };
  });
  const app = createApp({ db });
  const response = await request(app, "GET", "/admin/accounting-ops/reviews", { token: token("bookkeeper") });
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.data, []);
});

test("Accounting Ops assign creates intervention and audit log", async () => {
  const db = mockDb((sql, params) => {
    if (sql.includes("SELECT * FROM accounting_review_items")) return { rows: [{ id: 1, business_id: 1, status: "new", confidence_score: 7, confidence_band: "medium" }] };
    if (sql.includes("UPDATE accounting_review_items")) return { rows: [{ id: 1, business_id: 1, status: "assigned", assigned_admin_id: params[1] }] };
    if (sql.includes("INSERT INTO bookkeeper_interventions")) return { rows: [{ id: 10, review_item_id: params[0], intervention_type: params[4], reason: params[7] }] };
    return { rows: [] };
  });
  const app = createApp({ db });
  const response = await request(app, "PATCH", "/admin/accounting-ops/reviews/1/assign", { token: token("bookkeeper"), body: { reason: "taking queue item", assignedAdminId: 4 } });
  assert.equal(response.status, 200);
  assert.equal(response.body.status, "assigned");
  assert.ok(db.calls.some((call) => call.sql.includes("INSERT INTO bookkeeper_interventions")));
  assert.ok(db.calls.some((call) => call.sql.includes("INSERT INTO admin_audit_logs")));
});

test("Accounting Ops resolving requires reason and bookkeeper can resolve simple reviews", async () => {
  const db = mockDb((sql) => {
    if (sql.includes("SELECT * FROM accounting_review_items")) return { rows: [{ id: 1, business_id: 1, status: "assigned", confidence_score: 8, confidence_band: "medium", risk_reasons: [] }] };
    if (sql.includes("UPDATE accounting_review_items")) return { rows: [{ id: 1, business_id: 1, status: "resolved" }] };
    if (sql.includes("INSERT INTO bookkeeper_interventions")) return { rows: [{ id: 11, review_item_id: 1, intervention_type: "resolved_without_posting" }] };
    return { rows: [] };
  });
  const app = createApp({ db });
  const missingReason = await request(app, "POST", "/admin/accounting-ops/reviews/1/resolve", { token: token("bookkeeper"), body: {} });
  assert.equal(missingReason.status, 400);
  assert.equal(missingReason.body.error.code, "REASON_REQUIRED");

  const response = await request(app, "POST", "/admin/accounting-ops/reviews/1/resolve", { token: token("bookkeeper"), body: { reason: "simple suggestion accepted" } });
  assert.equal(response.status, 200);
  assert.equal(response.body.status, "resolved");
});

test("Accounting Ops accounting lead can approve high-risk reviews", async () => {
  const db = mockDb((sql, params) => {
    if (sql.includes("SELECT * FROM accounting_review_items")) {
      return { rows: [{ id: 1, business_id: 1, status: "pending_lead_approval", requires_lead_approval: true, risk_reasons: ["loan_vs_income"] }] };
    }
    if (sql.includes("UPDATE accounting_review_items")) return { rows: [{ id: 1, business_id: 1, status: "ready_to_post", approved_by_admin_id: params[3] }] };
    if (sql.includes("INSERT INTO bookkeeper_interventions")) return { rows: [{ id: 20, review_item_id: params[0], intervention_type: params[4] }] };
    return { rows: [] };
  });
  const app = createApp({ db });
  const response = await request(app, "PATCH", "/admin/accounting-ops/reviews/1/status", { token: token("accounting_lead"), body: { reason: "lead approved", status: "ready_to_post" } });
  assert.equal(response.status, 200);
  assert.equal(response.body.approved_by_admin_id, 3);
  assert.ok(db.calls.some((call) => call.params?.includes("approved_by_accounting_lead")));
});

test("Accounting Ops bookkeeper and billing admins cannot post reviews", async () => {
  const db = mockDb();
  const app = createApp({ db });
  const bookkeeperPost = await request(app, "POST", "/admin/accounting-ops/reviews/1/post", { token: token("bookkeeper"), body: { reason: "post" } });
  const billingPost = await request(app, "POST", "/admin/accounting-ops/reviews/1/post", { token: token("billing_admin"), body: { reason: "post" } });
  assert.equal(bookkeeperPost.status, 403);
  assert.equal(billingPost.status, 403);
});

test("Accounting Ops posting unbalanced entry fails", async () => {
  const db = mockDb((sql) => {
    if (sql.includes("SELECT * FROM accounting_review_items")) {
      return { rows: [{ id: 1, business_id: 1, status: "ready_to_post", risk_reasons: [], suggested_journal_entry: { lines: [{ accountId: 1, debit: 100 }, { accountId: 2, credit: 50 }] } }] };
    }
    return { rows: [] };
  });
  const app = createApp({ db });
  const response = await request(app, "POST", "/admin/accounting-ops/reviews/1/post", { token: token("accounting_lead"), body: { reason: "post balanced only" } });
  assert.equal(response.status, 400);
  assert.equal(response.body.error.code, "UNBALANCED");
  assert.match(errorMessage(response.body), /debits must equal credits/);
});

test("Accounting Ops posting balanced high-risk review succeeds for accounting lead", async () => {
  const db = mockDb((sql, params) => {
    if (sql.includes("SELECT * FROM accounting_review_items")) {
      return { rows: [{ id: 1, business_id: 1, status: "ready_to_post", requires_lead_approval: true, risk_reasons: ["loan_vs_income"], suggested_journal_entry: { lines: [{ accountId: 1, debit: 100 }, { accountId: 2, credit: 100 }] } }] };
    }
    if (sql.includes("UPDATE accounting_review_items")) return { rows: [{ id: 1, business_id: 1, status: "posted", approved_by_admin_id: params[1] }] };
    if (sql.includes("INSERT INTO bookkeeper_interventions")) return { rows: [{ id: 12, review_item_id: params[0], intervention_type: params[4], posted_transaction_id: params[9] }] };
    return { rows: [] };
  });
  const app = createApp({ db });
  const response = await request(app, "POST", "/admin/accounting-ops/reviews/1/post", { token: token("accounting_lead"), body: { reason: "lead approved high-risk posting" } });
  assert.equal(response.status, 201);
  assert.equal(response.body.review.status, "posted");
  assert.ok(response.body.posted.journalEntry.id);
  assert.ok(db.calls.some((call) => call.sql.includes("INSERT INTO bookkeeper_interventions")));
  assert.ok(db.calls.some((call) => call.sql.includes("INSERT INTO admin_audit_logs")));
});

test("Accounting Ops manual intervention can be logged", async () => {
  const db = mockDb((sql, params) => {
    if (sql.includes("SELECT * FROM accounting_review_items")) return { rows: [{ id: 1, business_id: 1, status: "assigned", confidence_score: 5, confidence_band: "low" }] };
    if (sql.includes("INSERT INTO bookkeeper_interventions")) return { rows: [{ id: 13, review_item_id: params[0], intervention_type: params[4], reason: params[7] }] };
    return { rows: [] };
  });
  const app = createApp({ db });
  const response = await request(app, "POST", "/admin/accounting-ops/reviews/1/interventions", { token: token("bookkeeper"), body: { reason: "changed treatment", interventionType: "changed_accounting_treatment", humanDecision: { category: "supplies" } } });
  assert.equal(response.status, 201);
  assert.equal(response.body.intervention_type, "changed_accounting_treatment");
  assert.equal(response.body.meta.requestId, response.headers["x-request-id"]);

  const global = await request(app, "POST", "/admin/accounting-ops/interventions", { token: token("bookkeeper"), body: { reason: "global route", reviewItemId: 1, type: "changed_accounting_treatment", humanDecision: { category: "supplies" } } });
  assert.equal(global.status, 201);
  assert.equal(global.body.data.intervention_type, "changed_accounting_treatment");
});

test("Accounting Ops customer clarification request can be drafted", async () => {
  const db = mockDb((sql, params) => {
    if (sql.includes("SELECT * FROM accounting_review_items")) return { rows: [{ id: 1, business_id: 1, user_id: 2, status: "new" }] };
    if (sql.includes("INSERT INTO customer_clarification_requests")) return { rows: [{ id: 7, review_item_id: params[0], business_id: params[1], drafted_question: params[3], status: "draft" }] };
    if (sql.includes("UPDATE accounting_review_items")) return { rows: [{ id: 1, business_id: 1, status: "needs_customer_clarification" }] };
    if (sql.includes("INSERT INTO bookkeeper_interventions")) return { rows: [{ id: 14, review_item_id: params[0], intervention_type: "sent_customer_clarification" }] };
    return { rows: [] };
  });
  const app = createApp({ db });
  const response = await request(app, "POST", "/admin/accounting-ops/reviews/1/clarification", { token: token("bookkeeper"), body: { reason: "need payment method", draftedQuestion: "Was this paid by card or cash?" } });
  assert.equal(response.status, 201);
  assert.equal(response.body.clarification.drafted_question, "Was this paid by card or cash?");
  assert.equal(response.body.deliveryStatus, "not_configured");
  assert.ok(db.calls.some((call) => call.sql.includes("INSERT INTO admin_audit_logs")));
});

test("Internal Ask Kyakya stores admin and assistant messages", async () => {
  const db = mockDb((sql, params) => {
    if (sql.includes("INSERT INTO internal_kyakya_chats") && params[3] === "How should I treat this?") return { rows: [{ id: 1, message_role: "admin", message: params[3] }] };
    if (sql.includes("INSERT INTO internal_kyakya_chats") && params[3] === "Frontend question payload") return { rows: [{ id: 3, review_item_id: params[1], message_role: "admin", message: params[3] }] };
    if (sql.includes("INSERT INTO internal_kyakya_chats")) return { rows: [{ id: 2, message_role: "assistant", message: params[3] }] };
    return { rows: [] };
  });
  const app = createApp({ db });
  const blocked = await request(app, "POST", "/admin/internal-ask-kyakya", { token: token("read_only_admin"), body: { reason: "ask", message: "Nope" } });
  assert.equal(blocked.status, 403);

  const response = await request(app, "POST", "/admin/internal-ask-kyakya", { token: token("bookkeeper"), body: { reason: "need help", message: "How should I treat this?", businessId: 1 } });
  assert.equal(response.status, 201);
  assert.equal(response.body.aiServiceStatus, "not_configured");
  assert.equal(response.body.adminMessage.message_role, "admin");
  assert.equal(response.body.assistantMessage.message_role, "assistant");

  const frontendPayload = await request(app, "POST", "/admin/internal-ask-kyakya", { token: token("bookkeeper"), body: { question: "Frontend question payload", contextReviewId: 12 } });
  assert.equal(frontendPayload.status, 201);
  assert.equal(frontendPayload.body.adminMessage.review_item_id, 12);
  assert.equal(frontendPayload.body.aiServiceStatus, "not_configured");
});

test("Internal Ask Kyakya rate limit returns request id", async () => {
  const db = mockDb((sql) => {
    if (sql.includes("INSERT INTO internal_kyakya_chats")) return { rows: [{ id: 1, message_role: sql.includes("'assistant'") ? "assistant" : "admin" }] };
    return { rows: [] };
  });
  const app = createApp({ db });
  let response;
  for (let i = 0; i < 31; i += 1) {
    response = await request(app, "POST", "/admin/internal-ask-kyakya", { token: token("bookkeeper"), body: { reason: "test", message: `Question ${i}` } });
  }
  assert.equal(response.status, 429);
  assert.equal(errorMessage(response.body), "internal Ask Kyakya rate limit exceeded");
  assert.ok(response.headers["x-request-id"]);
  assert.equal(response.body.meta.requestId, response.headers["x-request-id"]);
});

test("admin can list Kyakya chat threads through kyakya-admin-api proxy", async () => {
  const db = mockDb();
  const fetchCalls = [];
  const app = createApp({
    db,
    fetchImpl: async (url, options = {}) => {
      fetchCalls.push({ url: String(url), options });
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            threads: [{ id: "thread_1", business_id: 12, latest_message: "Hello" }],
          });
        },
      };
    },
    kyakyaMvpApiBaseUrl: "http://localhost:3000",
    kyakyaMvpAdminBearerToken: "internal-service-token",
  });

  const adminToken = token("bookkeeper");
  const response = await request(app, "GET", "/admin/kyakya/chat/threads?businessId=12", {
    token: adminToken,
  });

  assert.equal(response.status, 200);
  assert.equal(response.body.items[0].id, "thread_1");
  assert.equal(response.body.data[0].business_id, 12);
  assert.match(fetchCalls[0].url, /\/admin\/chat\/threads\?businessId=12/);
  assert.equal(fetchCalls[0].options.headers.Authorization, "Bearer internal-service-token");
  assert.notEqual(fetchCalls[0].options.headers.Authorization, `Bearer ${adminToken}`);
});

test("admin can inspect a Kyakya decision through kyakya-admin-api proxy", async () => {
  const db = mockDb();
  const app = createApp({
    db,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({
          decision: { id: "decision_7", route: "send_to_review", confidence: 0.42 },
        });
      },
    }),
    kyakyaMvpApiBaseUrl: "http://localhost:3000",
    kyakyaMvpAdminBearerToken: "internal-service-token",
  });

  const response = await request(app, "GET", "/admin/kyakya/chat/decisions/decision_7", {
    token: token("bookkeeper"),
  });

  assert.equal(response.status, 200);
  assert.equal(response.body.decision.id, "decision_7");
  assert.equal(response.body.data.route, "send_to_review");
});

test("admin can read product dashboard summary through kyakya-admin-api", async () => {
  const db = mockDb();
  const fetchCalls = [];
  const app = createApp({
    db,
    fetchImpl: async (url, options = {}) => {
      fetchCalls.push({ url: String(url), options });
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            metrics: {
              revenue: 125000,
              cash: 42000,
              pendingReviewCount: 8,
            },
          });
        },
      };
    },
    kyakyaMvpApiBaseUrl: "http://localhost:3000",
    kyakyaMvpAdminBearerToken: "internal-service-token",
  });

  const response = await request(app, "GET", "/admin/businesses/12/product/dashboard-summary", {
    token: token("bookkeeper"),
  });

  assert.equal(response.status, 200);
  assert.equal(response.body.data.metrics.revenue, 125000);
  assert.equal(fetchCalls[0].options.headers["x-business-id"], "12");
  assert.match(fetchCalls[0].url, /\/dashboard\/summary$/);
});

test("admin can read product review queue through kyakya-admin-api", async () => {
  const db = mockDb();
  const app = createApp({
    db,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({
          importedTransactions: [
            { id: 97, description: "ComEd automatic payment", amount: "-643.56" },
          ],
        });
      },
    }),
    kyakyaMvpApiBaseUrl: "http://localhost:3000",
    kyakyaMvpAdminBearerToken: "internal-service-token",
  });

  const response = await request(app, "GET", "/admin/businesses/12/product/review-queue", {
    token: token("bookkeeper"),
  });

  assert.equal(response.status, 200);
  assert.equal(response.body.data.importedTransactions[0].id, 97);
});

test("upstream product proxy failures normalize to clear admin api errors", async () => {
  const db = mockDb();
  const app = createApp({
    db,
    fetchImpl: async () => ({
      ok: false,
      status: 500,
      async text() {
        return JSON.stringify({ message: "upstream exploded" });
      },
    }),
    kyakyaMvpApiBaseUrl: "http://localhost:3000",
    kyakyaMvpAdminBearerToken: "internal-service-token",
  });

  const response = await request(app, "GET", "/admin/businesses/12/product/reports/profit-loss", {
    token: token("bookkeeper"),
  });

  assert.equal(response.status, 502);
  assert.equal(errorMessage(response.body), "failed to read product report");
});

test("unauthorized admin cannot read Kyakya visibility proxy routes", async () => {
  const db = mockDb();
  let called = false;
  const app = createApp({
    db,
    fetchImpl: async () => {
      called = true;
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({ threads: [] });
        },
      };
    },
    kyakyaMvpApiBaseUrl: "http://localhost:3000",
    kyakyaMvpAdminBearerToken: "internal-service-token",
  });

  const response = await request(app, "GET", "/admin/kyakya/chat/threads", {
    token: token("billing_admin"),
  });

  assert.equal(response.status, 403);
  assert.equal(errorMessage(response.body), "admin permission not permitted");
  assert.equal(called, false);
});

test("missing KYAKYA_MVP_API_BASE_URL returns not_configured for Kyakya visibility proxy", async () => {
  const db = mockDb();
  const app = createApp({
    db,
    fetchImpl: async () => {
      throw new Error("fetch should not be called");
    },
    kyakyaMvpApiBaseUrl: "",
    kyakyaMvpAdminBearerToken: "internal-service-token",
  });

  const response = await request(app, "GET", "/admin/kyakya/chat/threads", {
    token: token("bookkeeper"),
  });

  assert.equal(response.status, 502);
  assert.equal(response.body.data.status, "not_configured");
  assert.equal(response.body.data.message, "KYAKYA_MVP_API_BASE_URL is not configured");
  assert.ok(response.headers["x-request-id"]);
  assert.equal(response.body.meta.requestId, response.headers["x-request-id"]);
});

test("not_configured responses include request id", async () => {
  const db = mockDb();
  const app = createApp({ db });
  const response = await request(app, "POST", "/admin/uploads/signed-url", { token: token("support_admin"), body: {} });
  assert.equal(response.status, 501);
  assert.equal(response.body.data.status, "not_configured");
  assert.ok(response.headers["x-request-id"]);
  assert.equal(response.body.meta.requestId, response.headers["x-request-id"]);
});

test("Business memory rule can be created and audited", async () => {
  const db = mockDb((sql, params) => {
    if (sql.includes("INSERT INTO business_memory_rules")) return { rows: [{ id: 5, business_id: params[0], rule_name: params[1], trigger_type: params[2], trigger_value: params[3], status: params[7] }] };
    return { rows: [] };
  });
  const app = createApp({ db });
  const response = await request(app, "POST", "/admin/accounting-ops/business-memory", { token: token("accounting_lead"), body: { reason: "repeat vendor rule", businessId: 1, ruleName: "Square deposits", triggerType: "vendor", triggerValue: "Square", accountingTreatment: { account: "Revenue" } } });
  assert.equal(response.status, 201);
  assert.equal(response.body.rule_name, "Square deposits");
  assert.ok(db.calls.some((call) => call.sql.includes("INSERT INTO admin_audit_logs")));
});

test("Industry playbook suggestion can be created", async () => {
  const db = mockDb((sql, params) => {
    if (sql.includes("INSERT INTO industry_playbook_suggestions")) return { rows: [{ id: 8, industry: params[0], suggested_rule_name: params[1], status: "suggested" }] };
    return { rows: [] };
  });
  const app = createApp({ db });
  const response = await request(app, "POST", "/admin/accounting-ops/industry-playbooks/suggestions", { token: token("accounting_lead"), body: { reason: "nail salon pattern", industry: "Nail salon", suggestedRuleName: "Gift card liability", suggestedRule: { treatment: "deferred_revenue" } } });
  assert.equal(response.status, 201);
  assert.equal(response.body.suggested_rule_name, "Gift card liability");
});

test("Accounting Ops data quality aggregates review risk", async () => {
  const db = mockDb((sql) => {
    if (sql.includes("created_at < NOW()")) return { rows: [{ count: 2 }] };
    if (sql.includes("confidence_band = 'low'")) return { rows: [{ count: 3 }] };
    if (sql.includes("pending_lead_approval")) return { rows: [{ count: 4 }] };
    return { rows: [] };
  });
  const app = createApp({ db });
  const response = await request(app, "GET", "/admin/accounting-ops/data-quality", { token: token("engineering_admin") });
  assert.equal(response.status, 200);
  assert.equal(response.body.staleAssignedReviews, 2);
  assert.equal(response.body.lowConfidenceItems, 3);
  assert.equal(response.body.pendingLeadApproval, 4);
});

test("Admin users can be managed by super admin only", async () => {
  const db = mockDb((sql, params) => {
    if (sql.includes("INSERT INTO admin_users")) return { rows: [{ id: 20, email: params[0], role: params[3], status: params[4] }] };
    return { rows: [] };
  });
  const app = createApp({ db });
  const blocked = await request(app, "POST", "/admin/admin-users", { token: token("support_admin"), body: { reason: "no", email: "new@kyakya.local" } });
  assert.equal(blocked.status, 403);

  const response = await request(app, "POST", "/admin/admin-users", { token: token("super_admin"), body: { reason: "hire", email: "new@kyakya.local", role: "read_only_admin", status: "invited" } });
  assert.equal(response.status, 201);
  assert.equal(response.body.email, "new@kyakya.local");
  assert.equal(response.body.role, "read_only_admin");
  assert.ok(db.calls.some((call) => call.sql.includes("INSERT INTO admin_audit_logs")));
});

test("System health returns operational status shape", async () => {
  const db = mockDb((sql) => {
    if (sql === "SELECT 1") return { rows: [{ "?column?": 1 }] };
    if (sql.includes("FROM uploads")) return { rows: [{ count: 1 }] };
    if (sql.includes("FROM data_quality_issues")) return { rows: [{ count: 2 }] };
    return { rows: [] };
  });
  const app = createApp({ db });
  const response = await request(app, "GET", "/admin/system-health", { token: token("engineering_admin") });
  assert.equal(response.status, 200);
  assert.equal(response.body.apiStatus, "ok");
  assert.equal(response.body.data.aiProviderStatus, "not_configured");
  assert.ok(response.body.data.notConfigured.includes("queue"));
  assert.ok(response.body.data.notConfigured.includes("aiProvider"));
  assert.equal(response.body.failedJobs, 1);
  assert.equal(response.body.openDataQualityIssues, 2);
  assert.ok(response.body.requestId);
  assert.equal(response.body.meta.requestId, response.headers["x-request-id"]);
});

test("admin login returns normalized admin identity with token", async () => {
  const hash = await bcrypt.hash("AdminDemo123!", 4);
  const db = mockDb((sql) => {
    if (sql.includes("FROM admin_users")) return { rows: [{ id: 1, email: "admin@kyakya.local", password_hash: hash, role: "super_admin", status: "active", name: "Admin" }] };
    return { rows: [] };
  });
  const app = createApp({ db });
  const response = await request(app, "POST", "/admin/auth/login", { body: { email: "admin@kyakya.local", password: "AdminDemo123!" } });
  assert.equal(response.status, 200);
  assert.ok(response.body.data.token);
  assert.equal(response.body.data.role, "super_admin");
  assert.equal(response.body.data.id, "admin_1");
  assert.ok(response.body.meta.requestId);
  assert.equal(response.body.meta.requestId, response.headers["x-request-id"]);
});

test("login auth failures include x-request-id and structured error", async () => {
  const db = mockDb(() => ({ rows: [] }));
  const app = createApp({ db });
  const response = await request(app, "POST", "/admin/auth/login", { body: { email: "missing@kyakya.local", password: "wrong-password" } });
  assert.equal(response.status, 401);
  assert.equal(response.body.error.code, "UNAUTHORIZED");
  assert.equal(errorMessage(response.body), "invalid admin credentials");
  assert.ok(response.headers["x-request-id"]);
  assert.equal(response.body.meta.requestId, response.headers["x-request-id"]);
});

test("dashboard summary returns valid shape", async () => {
  const db = mockDb((sql) => {
    if (sql.includes("FROM businesses;")) return { rows: [{ total: 2, total_including_demo: 3, customer: 1, pilot: 1, demo: 1, excluded_demo: 1, new_this_month: 1, suspended: 0, churned: 0 }] };
    if (sql.includes("FROM subscriptions")) return { rows: [{ paid: 1, free: 1, mrr_cents: 7900 }] };
    if (sql.includes("needs_followup = true")) return { rows: [{ count: 3 }] };
    if (sql.includes("SUM(ABS(transactions.amount))")) return { rows: [{ count: 10, volume: "2500" }] };
    return { rows: [] };
  });
  const app = createApp({ db });
  const response = await request(app, "GET", "/admin/summary", { token: token() });
  assert.equal(response.status, 200);
  assert.equal(response.body.totalBusinesses, 2);
  assert.equal(response.body.paidBusinesses, 1);
  assert.equal(response.body.openReviewItems, 3);
  assert.equal(response.body.data.bookkeptValueUsdCents, 250000);
  assert.ok(response.body.systemHealth);
});

test("summary series returns frontend chart data", async () => {
  const db = mockDb((sql) => {
    assert.match(sql, /generate_series/);
    return { rows: [{ date: "2026-05-01", value: "12", value_cents: null }] };
  });
  const app = createApp({ db });
  const response = await request(app, "GET", "/admin/summary/series?metric=transactions&range=30d", { token: token() });
  assert.equal(response.status, 200);
  assert.equal(response.body.data[0].date, "2026-05-01");
  assert.equal(response.body.meta.metric, "transactions");
});

test("dashboard summary includes recent businesses and review items", async () => {
  const db = mockDb((sql) => {
    if (sql.includes("FROM businesses;")) return { rows: [{ total: 1, total_including_demo: 2, customer: 1, pilot: 0, demo: 1, excluded_demo: 1, new_this_month: 1, suspended: 0, churned: 0 }] };
    if (sql.includes("FROM subscriptions")) return { rows: [{ paid: 1, free: 0, mrr_cents: 7900 }] };
    if (sql.includes("SUM(ABS(transactions.amount))")) return { rows: [{ count: 10, volume: "5000" }] };
    if (sql.includes("transactions.needs_followup = true") && sql.includes("COUNT(*)::int AS count")) return { rows: [{ count: 2 }] };
    if (sql.includes("SELECT * FROM businesses WHERE NOT")) return { rows: [{ id: 1, name: "Marc Nail Salon" }] };
    if (sql.includes("SELECT transactions.*")) return { rows: [{ id: 2, description: "Needs review" }] };
    if (sql.includes("FROM uploads")) return { rows: [{ count: 0 }] };
    return { rows: [] };
  });
  const app = createApp({ db });
  const response = await request(app, "GET", "/admin/summary", { token: token() });
  assert.equal(response.status, 200);
  assert.equal(response.body.recentBusinesses[0].name, "Marc Nail Salon");
  assert.equal(response.body.recentReviewItems[0].description, "Needs review");
});

test("business list supports pagination and search", async () => {
  const db = mockDb((sql, params) => {
    assert.match(sql, /LIMIT/);
    assert.equal(params.at(-2), 10);
    assert.equal(params.at(-1), 10);
    return { rows: [{ id: 7, name: "Marc Nail Salon", owner_email: "marc@kyakya.local", total_count: 20 }] };
  });
  const app = createApp({ db });
  const response = await request(app, "GET", "/admin/businesses?page=2&limit=10&search=marc", { token: token() });
  assert.equal(response.status, 200);
  assert.equal(response.body.page, 2);
  assert.equal(response.body.total, 20);
  assert.equal(response.body.items[0].name, "Marc Nail Salon");
  assert.equal(response.body.pagination.totalPages, 2);
});

test("business list supports account segment filters and demo fields", async () => {
  const db = mockDb((sql, params) => {
    assert.match(sql, /account_segment/);
    assert.equal(params[0], "demo");
    return { rows: [{ id: 9, name: "Demo Salon", derived_account_segment: "demo", derived_excluded_from_metrics: true, demo_scenario_key: "demo_salon", total_count: 1 }] };
  });
  const app = createApp({ db });
  const response = await request(app, "GET", "/admin/businesses?segment=demo", { token: token() });
  assert.equal(response.status, 200);
  assert.equal(response.body.data[0].accountSegment, "demo");
  assert.equal(response.body.data[0].isDemo, true);
  assert.equal(response.body.data[0].excludedFromMetrics, true);
});

test("demo accounts endpoint returns demo businesses only", async () => {
  const db = mockDb((sql) => {
    assert.match(sql, /WHERE .*account_segment/s);
    return { rows: [{ id: 9, name: "Demo Salon", business_type: "Nail salon", derived_account_segment: "demo", derived_excluded_from_metrics: true, demo_scenario_key: "demo_salon", last_seeded_at: "2026-05-01T00:00:00.000Z", transaction_count: 25, review_count: 2, total_count: 1 }] };
  });
  const app = createApp({ db });
  const response = await request(app, "GET", "/admin/demo-accounts", { token: token("qa_admin") });
  assert.equal(response.status, 200);
  assert.equal(response.body.data[0].accountSegment, "demo");
  assert.equal(response.body.data[0].transactionCount, 25);
});

test("account segment mutation requires reason and audits demo exclusion", async () => {
  const db = mockDb((sql, params) => {
    if (sql.includes("SELECT * FROM businesses")) return { rows: [{ id: 9, name: "Demo Salon", account_segment: "customer" }] };
    if (sql.includes("UPDATE businesses")) {
      assert.equal(params[1], "demo");
      assert.equal(params[2], true);
      return { rows: [{ id: 9, name: "Demo Salon", account_segment: "demo", excluded_from_metrics: true }] };
    }
    return { rows: [] };
  });
  const app = createApp({ db });
  const missingReason = await request(app, "PATCH", "/admin/businesses/9/account-segment", { token: token("super_admin"), body: { accountSegment: "demo" } });
  assert.equal(missingReason.status, 400);
  const response = await request(app, "PATCH", "/admin/businesses/9/account-segment", { token: token("super_admin"), body: { accountSegment: "demo", reason: "internal QA seed account" } });
  assert.equal(response.status, 200);
  assert.equal(response.body.data.accountSegment, "demo");
  assert.ok(db.calls.some((call) => call.tx && call.sql.includes("INSERT INTO admin_audit_logs")));
});

test("business overview returns cents and status contract", async () => {
  const db = mockDb((sql) => {
    if (sql.includes("SELECT id, name, currency")) return { rows: [{ id: 1, name: "Marc Nail Salon", currency: "USD", updated_at: "2026-05-01T00:00:00.000Z" }] };
    if (sql.includes("COALESCE(SUM(ABS(amount))")) return { rows: [{ count: 12, value: "12345.67", last_active_at: "2026-05-01T00:00:00.000Z" }] };
    if (sql.includes("needs_followup = true")) return { rows: [{ count: 3 }] };
    if (sql.includes("FROM subscriptions")) return { rows: [{ business_id: 1, plan: "kyakya_pro", status: "active", billing_cycle: "monthly" }] };
    if (sql.includes("FROM uploads")) return { rows: [{ count: 1 }] };
    if (sql.includes("FROM data_quality_issues")) return { rows: [{ count: 2 }] };
    if (sql.includes("FROM chart_of_accounts")) return { rows: [] };
    return { rows: [] };
  });
  const app = createApp({ db });
  const response = await request(app, "GET", "/admin/businesses/1/overview", { token: token() });
  assert.equal(response.status, 200);
  assert.equal(response.body.data.bookkeptValueCents, 1234567);
  assert.equal(response.body.data.currency, "USD");
  assert.equal(response.body.data.planDisplayName, "Kyakya Pro");
});

test("business list validates plan filters and uses safe sort", async () => {
  const db = mockDb((sql, params) => {
    assert.match(sql, /ORDER BY businesses\.name ASC/);
    assert.equal(params[0], "kyakya_pro");
    return { rows: [{ id: 7, name: "Marc Nail Salon", plan: "kyakya_pro", total_count: 1 }] };
  });
  const app = createApp({ db });
  const response = await request(app, "GET", "/admin/businesses?plan=kyakya_pro&sortBy=name&sortDirection=asc", { token: token() });
  assert.equal(response.status, 200);

  const invalid = await request(app, "GET", "/admin/businesses?plan=enterprise", { token: token() });
  assert.equal(invalid.status, 400);
  assert.match(errorMessage(invalid.body), /plan must be one of/);
});

test("invalid business id returns 400 before querying accounting endpoints", async () => {
  const db = mockDb();
  const app = createApp({ db });
  const response = await request(app, "GET", "/admin/businesses/not-a-number/transactions", { token: token("accounting_lead") });
  assert.equal(response.status, 400);
  assert.match(errorMessage(response.body), /businessId must be a positive integer/);
});

test("server errors are masked in responses", async () => {
  const originalError = console.error;
  console.error = () => {};
  const db = mockDb((sql) => {
    if (sql.includes("FROM businesses")) throw new Error("database password leaked in driver error");
    return { rows: [] };
  });
  try {
    const app = createApp({ db });
    const response = await request(app, "GET", "/admin/businesses", { token: token() });
    assert.equal(response.status, 500);
    assert.equal(errorMessage(response.body), "failed to read businesses");
  } finally {
    console.error = originalError;
  }
});

test("journal entry cannot post if unbalanced", async () => {
  const db = mockDb();
  const app = createApp({ db });
  const response = await request(app, "POST", "/admin/businesses/1/journal-entries", { token: token("accounting_lead"), body: { reason: "correction", lines: [{ accountId: 1, debit: 100 }, { accountId: 2, credit: 50 }] } });
  assert.equal(response.status, 400);
  assert.match(errorMessage(response.body), /debits must equal credits/);
});

test("journal entry creates audit log", async () => {
  const db = mockDb();
  const app = createApp({ db });
  const response = await request(app, "POST", "/admin/businesses/1/journal-entries", { token: token("accounting_lead"), body: { reason: "correction", memo: "Admin adjustment", lines: [{ accountId: 1, debit: 100 }, { accountId: 2, credit: 100 }] } });
  assert.equal(response.status, 201);
  assert.ok(db.calls.some((call) => call.sql.includes("INSERT INTO admin_audit_logs")));
});

test("journal entry creation supports Idempotency-Key", async () => {
  const db = mockDb();
  const app = createApp({ db });
  const body = { reason: "correction", memo: "Admin adjustment", lines: [{ accountId: 1, debit: 100 }, { accountId: 2, credit: 100 }] };
  const first = await request(app, "POST", "/admin/businesses/1/journal-entries", { token: token("accounting_lead"), body, headers: { "Idempotency-Key": "journal-1" } });
  const second = await request(app, "POST", "/admin/businesses/1/journal-entries", { token: token("accounting_lead"), body, headers: { "Idempotency-Key": "journal-1" } });
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  assert.equal(db.calls.filter((call) => call.sql.includes("INSERT INTO transactions")).length, 1);
});

test("support admin can create internal business notes with audit log", async () => {
  const db = mockDb((sql) => {
    if (sql.includes("INSERT INTO admin_notes")) return { rows: [{ id: 10, business_id: 1, admin_id: 3, note: "Customer asked about reports" }] };
    return { rows: [] };
  });
  const app = createApp({ db });
  const response = await request(app, "POST", "/admin/businesses/1/notes", { token: token("support_admin"), body: { note: "Customer asked about reports" } });
  assert.equal(response.status, 201);
  assert.equal(response.body.note, "Customer asked about reports");
  assert.ok(db.calls.some((call) => call.sql.includes("INSERT INTO admin_audit_logs")));
});

test("business notes are paginated", async () => {
  const db = mockDb((sql, params) => {
    assert.match(sql, /FROM admin_notes/);
    assert.deepEqual(params, [1, 10, 10]);
    return { rows: [{ id: 11, business_id: 1, note: "Follow up", total_count: 12 }] };
  });
  const app = createApp({ db });
  const response = await request(app, "GET", "/admin/businesses/1/notes?page=2&limit=10", { token: token("support_admin") });
  assert.equal(response.status, 200);
  assert.equal(response.body.total, 12);
  assert.equal(response.body.items[0].note, "Follow up");
});

test("review update creates audit log", async () => {
  const db = mockDb((sql) => {
    if (sql.includes("SELECT * FROM transactions")) return { rows: [{ id: 5, business_id: 1, category: "needs review" }] };
    if (sql.includes("UPDATE transactions")) return { rows: [{ id: 5, business_id: 1, category: "supplies", needs_followup: false }] };
    return { rows: [] };
  });
  const app = createApp({ db });
  const response = await request(app, "PATCH", "/admin/reviews/5", { token: token("accounting_lead"), body: { reason: "receipt confirmed", action: "change_category", category: "supplies" } });
  assert.equal(response.status, 200);
  assert.ok(db.calls.some((call) => call.sql.includes("INSERT INTO admin_audit_logs")));
});

test("unsupported review action is rejected", async () => {
  const db = mockDb();
  const app = createApp({ db });
  const response = await request(app, "PATCH", "/admin/reviews/5", { token: token("accounting_lead"), body: { reason: "bad action", action: "delete" } });
  assert.equal(response.status, 400);
  assert.match(errorMessage(response.body), /unsupported review action/);
});

test("subscription update creates audit log", async () => {
  const db = mockDb((sql) => {
    if (sql.includes("SELECT * FROM subscriptions")) return { rows: [{ business_id: 1, plan: "free", status: "active", billing_cycle: "monthly" }] };
    if (sql.includes("INSERT INTO subscriptions")) return { rows: [{ business_id: 1, plan: "kyakya_pro", status: "active", billing_cycle: "monthly" }] };
    return { rows: [] };
  });
  const app = createApp({ db });
  const response = await request(app, "PATCH", "/admin/businesses/1/subscription", { token: token("billing_admin"), body: { reason: "manual plan correction", plan: "kyakya_pro" } });
  assert.equal(response.status, 200);
  assert.ok(db.calls.some((call) => call.sql.includes("INSERT INTO admin_audit_logs")));
});

test("subscription update validates plan", async () => {
  const db = mockDb((sql) => {
    if (sql.includes("SELECT * FROM subscriptions")) return { rows: [{ business_id: 1, plan: "free", status: "active", billing_cycle: "monthly" }] };
    return { rows: [] };
  });
  const app = createApp({ db });
  const response = await request(app, "PATCH", "/admin/businesses/1/subscription", { token: token("billing_admin"), body: { reason: "bad plan", plan: "enterprise" } });
  assert.equal(response.status, 400);
  assert.match(errorMessage(response.body), /plan must be one of/);
});

test("subscriptions list supports pagination and filters", async () => {
  const db = mockDb((sql, params) => {
    assert.match(sql, /FROM subscriptions/);
    assert.match(sql, /subscriptions\.plan = \$1/);
    assert.deepEqual(params, ["kyakya_pro", 25, 0]);
    return { rows: [{ business_id: 1, plan: "kyakya_pro", status: "active", business_name: "Marc Nail Salon", total_count: 1 }] };
  });
  const app = createApp({ db });
  const response = await request(app, "GET", "/admin/subscriptions?plan=kyakya_pro", { token: token("billing_admin") });
  assert.equal(response.status, 200);
  assert.equal(response.body.total, 1);
  assert.equal(response.body.items[0].plan, "kyakya_pro");
});

test("usage list returns plan limits per business", async () => {
  const db = mockDb((sql) => {
    assert.match(sql, /FROM businesses/);
    assert.match(sql, /LEFT JOIN subscriptions/);
    return { rows: [{ business_id: 1, business_name: "Marc Nail Salon", plan: "kyakya_pro", status: "active", transactions: 100, volume: "158256.74", total_count: 1 }] };
  });
  const app = createApp({ db });
  const response = await request(app, "GET", "/admin/usage", { token: token("billing_admin") });
  assert.equal(response.status, 200);
  assert.equal(response.body.items[0].limits.max_transactions, null);
  assert.equal(response.body.items[0].transactionLimit, null);
  assert.equal(response.body.items[0].transactionVolumeCents, 15825674);
  assert.equal(response.body.items[0].overLimit, false);
});

test("trial balance detects imbalance", async () => {
  const db = mockDb(() => ({
    rows: [
      { account_id: 1, account_name: "Cash", account_type: "asset", debit_total: "100", credit_total: "0" },
      { account_id: 2, account_name: "Revenue", account_type: "income", debit_total: "0", credit_total: "90" },
    ],
  }));
  const app = createApp({ db });
  const response = await request(app, "GET", "/admin/businesses/1/trial-balance", { token: token("accounting_lead") });
  assert.equal(response.status, 200);
  assert.equal(response.body.isBalanced, false);
  assert.equal(response.body.accounts[0].debitBalanceCents, 10000);
  assert.equal(response.body.accounts[0].normalBalanceOk, true);
  assert.equal(response.body.totalDebitsCents, 10000);
  assert.equal(response.body.meta.requestId, response.headers["x-request-id"]);
  assert.ok(response.body.warnings.length);
});

test("financial endpoints return canonical cents fields and meta", async () => {
  const db = mockDb((sql) => {
    if (sql.includes("FROM transactions") && sql.includes("COUNT(*) OVER()")) {
      return { rows: [{ id: 5, business_id: 1, amount: "123.45", intent: "expense", description: "Supplies", source: "manual", needs_followup: false, ledger_status: "posted", total_count: 1 }] };
    }
    if (sql.includes("FROM ledger_entries") && sql.includes("COUNT(*) OVER()")) {
      return { rows: [{ id: 8, transaction_id: 5, account_id: 3, account: "Supplies", account_type: "expense", debit: "123.45", credit: "0", memo: "Supplies", total_count: 1 }] };
    }
    if (sql.includes("SELECT transactions.*") && sql.includes("EXISTS")) {
      return { rows: [{ id: 5, business_id: 1, amount: "0", description: "Admin journal", created_at: "2026-05-01" }] };
    }
    if (sql.includes("FROM chart_of_accounts")) {
      return { rows: [{ account_id: 1, type: "income", name: "Service Revenue", debits: "0", credits: "1000" }] };
    }
    return { rows: [] };
  });
  const app = createApp({ db });

  const transactions = await request(app, "GET", "/admin/businesses/1/transactions", { token: token("accounting_lead") });
  assert.equal(transactions.status, 200);
  assert.equal(transactions.body.data[0].amountCents, 12345);
  assert.equal(transactions.body.meta.requestId, transactions.headers["x-request-id"]);

  const ledger = await request(app, "GET", "/admin/businesses/1/ledger", { token: token("accounting_lead") });
  assert.equal(ledger.status, 200);
  assert.equal(ledger.body.data[0].debitCents, 12345);

  const journals = await request(app, "GET", "/admin/businesses/1/journals", { token: token("accounting_lead") });
  assert.equal(journals.status, 200);
  assert.equal(journals.body.data[0].amountCents, 0);

  const report = await request(app, "GET", "/admin/businesses/1/reports/profit-loss", { token: token("accounting_lead") });
  assert.equal(report.status, 200);
  assert.equal(report.body.data.lines[0].amountCents, 100000);
  assert.equal(report.body.data.revenueCents, 100000);
});

test("financial JSON never exposes NaN or Infinity and ratios explain N/A", async () => {
  const db = mockDb((sql) => {
    if (sql.includes("FROM businesses")) return { rows: [{ id: 1, name: "Test Business", default_currency: "USD" }] };
    if (sql.includes("FROM subscriptions")) return { rows: [{ business_id: 1, plan: "free", status: "active", billing_cycle: "monthly" }] };
    if (sql.includes("FROM transactions") && sql.includes("COUNT(*)::int AS count")) return { rows: [{ count: 0, value: 0, last_active_at: null }] };
    if (sql.includes("FROM transactions") && sql.includes("needs_followup")) return { rows: [{ count: 0 }] };
    if (sql.includes("FROM chart_of_accounts")) return { rows: [] };
    return { rows: [] };
  });
  const app = createApp({ db });
  const endpoints = [
    "/admin/summary",
    "/admin/businesses/1/overview",
    "/admin/businesses/1/trial-balance",
    "/admin/businesses/1/reports?statement=P%26L",
    "/admin/businesses/1/ratios",
  ];
  for (const endpoint of endpoints) {
    const response = await request(app, "GET", endpoint, { token: token("super_admin") });
    assert.equal(response.status, 200, endpoint);
    assertNoUnsafeJson(response.body);
  }
  const ratios = await request(app, "GET", "/admin/businesses/1/ratios", { token: token("super_admin") });
  assert.ok(ratios.body.data.ratios.every((ratio) => ratio.value === null && ratio.displayValue === "N/A" && ratio.whyNa));
});

test("period year window maps to calendar-year dates", () => {
  const window = accounting.dateWindow({ period: "year", year: "2025" }, 1);
  assert.equal(window.startDate, "2025-01-01");
  assert.equal(window.endDate, "2025-12-31");
  assert.deepEqual(window.params, ["2025-01-01", "2025-12-31"]);
});

test("balance sheet honors year period as as-of end date", async () => {
  const db = mockDb((sql, params) => {
    assert.match(sql, /ledger_entries\.created_at < \(\$2::date \+ INTERVAL '1 day'\)/);
    assert.deepEqual(params, [1, "2025-12-31"]);
    return { rows: [] };
  });
  const result = await reports.balanceSheet(db, 1, { period: "year", year: "2025" });
  assert.equal(result.statement, "balance_sheet");
});

test("cash flow is calculated from cash ledger entries", async () => {
  const db = mockDb((sql, params) => {
    assert.match(sql, /FROM ledger_entries/);
    assert.match(sql, /JOIN chart_of_accounts/);
    assert.match(sql, /chart_of_accounts\.type = 'asset'/);
    assert.deepEqual(params, [1, "2025-01-01", "2025-12-31"]);
    return { rows: [{ cash_debits: "120", cash_credits: "50" }] };
  });
  const result = await reports.cashFlow(db, 1, { period: "year", year: "2025" });
  assert.equal(result.cashIn, 120);
  assert.equal(result.cashOut, 50);
  assert.equal(result.netCashMovement, 70);
});

test("reports debugger returns formula and matched line details", async () => {
  const db = mockDb((sql) => {
    if (sql.includes("FROM chart_of_accounts")) {
      return {
        rows: [
          { account_id: 1, type: "income", name: "Service Revenue", debits: "0", credits: "1000" },
          { type: "expense", name: "Rent", debits: "250", credits: "0" },
        ],
      };
    }
    if (sql.includes("FROM ledger_entries")) {
      return { rows: [{ id: 1, business_id: 1, transaction_id: 50, account_id: 1, debit: 0, credit: 1000 }] };
    }
    if (sql.includes("FROM transactions")) {
      return { rows: [{ id: 50, business_id: 1, amount: 1000 }] };
    }
    return { rows: [] };
  });
  const app = createApp({ db });
  const response = await request(app, "GET", "/admin/businesses/1/reports/debugger?statement=profit_loss&lineKey=Revenue", { token: token("accounting_lead") });
  assert.equal(response.status, 200);
  assert.match(response.body.formula, /Net income/);
  assert.equal(response.body.amount, 1000);
  assert.equal(response.body.ledgerEntriesIncluded[0].transaction_id, 50);
  assert.equal(response.body.transactionsIncluded[0].id, 50);
  assert.equal(response.body.reconciliationStatus, "calculated_from_ledger");
});

test("journal reversal rejects non-admin journal entries", async () => {
  const db = mockDb(() => ({ rows: [] }));
  const app = createApp({ db });
  const response = await request(app, "POST", "/admin/businesses/1/journal-entries/999/reverse", { token: token("accounting_lead"), body: { reason: "wrong journal" } });
  assert.equal(response.status, 400);
  assert.match(errorMessage(response.body), /only admin journal entries/);
});

test("journal reversal rejects already reversed entries", async () => {
  const db = mockDb((sql) => {
    if (sql.includes("FROM admin_journal_entries")) return { rows: [{ business_id: 1, transaction_id: 999, status: "reversed" }] };
    return { rows: [] };
  });
  const app = createApp({ db });
  const response = await request(app, "POST", "/admin/businesses/1/journal-entries/999/reverse", { token: token("accounting_lead"), body: { reason: "duplicate reversal" } });
  assert.equal(response.status, 409);
  assert.match(errorMessage(response.body), /already been reversed/);
});

test("data quality endpoint returns issue list", async () => {
  const db = mockDb((sql) => {
    if (sql.includes("FROM chart_of_accounts")) return { rows: [{ account_id: 1, account_name: "Cash", account_type: "asset", debit_total: "100", credit_total: "0" }] };
    return { rows: [{ count: 1 }] };
  });
  const app = createApp({ db });
  const response = await request(app, "GET", "/admin/businesses/1/data-quality", { token: token("engineering_admin") });
  assert.equal(response.status, 200);
  assert.ok(Array.isArray(response.body.issues));
});

test("data quality list returns stored issue pagination", async () => {
  const db = mockDb((sql, params) => {
    assert.match(sql, /FROM data_quality_issues/);
    assert.deepEqual(params, [1, "open", 25, 0]);
    return { rows: [{ id: 1, business_id: 1, issue_key: "negative_cash", status: "open", severity: "warning", total_count: 1 }] };
  });
  const app = createApp({ db });
  const response = await request(app, "GET", "/admin/data-quality?businessId=1&status=open", { token: token("engineering_admin") });
  assert.equal(response.status, 200);
  assert.equal(response.body.total, 1);
  assert.equal(response.body.items[0].issue_key, "negative_cash");
});

test("accounting scenarios endpoints expose read-only seed library", async () => {
  const scenarioRow = {
    id: 12,
    scenario_key: "cash_service_revenue",
    industry: "general",
    title: "Cash service revenue",
    customer_prompt: "I got paid $400 cash for landscaping.",
    expected_intent: "record_income",
    expected_posting_decision: "post",
    expected_routing_target: null,
    expected_confidence_band: "high",
    expected_debits: [{ account: "Cash", amount: 400 }],
    expected_credits: [{ account: "Service Revenue", amount: 400 }],
    expected_accounts: ["Cash", "Service Revenue"],
    expected_financial_statement_impact: { revenue: 400, cash: 400 },
    risk_reasons: [],
    missing_fields: [],
    tags: ["income"],
    source: "seed",
    status: "active",
    total_count: 1,
  };
  const db = mockDb((sql, params) => {
    if (sql.includes("COUNT(*) OVER()::int AS total_count")) {
      assert.deepEqual(params.slice(-2), [25, 0]);
      return { rows: [scenarioRow] };
    }
    if (sql.includes("WHERE scenario_key = $1")) {
      assert.equal(params[0], "cash_service_revenue");
      return { rows: [scenarioRow] };
    }
    return { rows: [] };
  });
  const app = createApp({ db });

  const list = await request(app, "GET", "/admin/accounting-scenarios", { token: token("read_only_admin") });
  assert.equal(list.status, 200);
  assert.equal(list.body.total, 1);
  assert.equal(list.body.items[0].scenarioKey, "cash_service_revenue");
  assert.equal(list.body.items[0].expectedDebits[0].account, "Cash");

  const detail = await request(app, "GET", "/admin/accounting-scenarios/cash_service_revenue", { token: token("read_only_admin") });
  assert.equal(detail.status, 200);
  assert.equal(detail.body.data.expectedPostingDecision, "post");
});

test("accounting scenario latest evaluation returns latest run summary", async () => {
  const db = mockDb((sql) => {
    if (sql.includes("SELECT run_id")) return { rows: [{ run_id: "run-1" }] };
    if (sql.includes("FROM accounting_scenario_evaluations")) {
      return {
        rows: [
          { scenario_key: "cash_service_revenue", passed: true, expected: { intent: "record_income" }, actual: { intent: "record_income" }, mismatches: [] },
          { scenario_key: "future_service_deposit", passed: false, expected: {}, actual: {}, mismatches: ["postingDecision"] },
        ],
      };
    }
    return { rows: [] };
  });
  const app = createApp({ db });
  const response = await request(app, "GET", "/admin/accounting-scenarios/evaluation/latest", { token: token("read_only_admin") });
  assert.equal(response.status, 200);
  assert.equal(response.body.data.runId, "run-1");
  assert.equal(response.body.data.total, 2);
  assert.equal(response.body.data.passed, 1);
  assert.equal(response.body.data.failed, 1);
});

test("reviews, activity, and audit list endpoints are paginated", async () => {
  const db = mockDb((sql, params) => {
    assert.match(sql, /COUNT\(\*\) OVER\(\)::int AS total_count/);
    assert.deepEqual(params.slice(-2), [5, 5]);
    return { rows: [{ id: 1, total_count: 6 }] };
  });
  const app = createApp({ db });
  const reviews = await request(app, "GET", "/admin/reviews?page=2&limit=5", { token: token("accounting_lead") });
  assert.equal(reviews.status, 200);
  assert.equal(reviews.total ?? reviews.body.total, 6);

  const activity = await request(app, "GET", "/admin/activity?page=2&limit=5", { token: token("support_admin") });
  assert.equal(activity.status, 200);
  assert.equal(activity.body.total, 6);

  const audit = await request(app, "GET", "/admin/audit?page=2&limit=5", { token: token("engineering_admin") });
  assert.equal(audit.status, 200);
  assert.equal(audit.body.total, 6);
});

test("validate ledger action requires reason and writes audit log", async () => {
  const db = mockDb((sql) => {
    if (sql.includes("FROM chart_of_accounts")) return { rows: [] };
    return { rows: [{ count: 0 }] };
  });
  const app = createApp({ db });
  const missingReason = await request(app, "POST", "/admin/businesses/1/validate-ledger", { token: token("accounting_lead"), body: {} });
  assert.equal(missingReason.status, 400);

  const response = await request(app, "POST", "/admin/businesses/1/validate-ledger", { token: token("accounting_lead"), body: { reason: "monthly admin check" } });
  assert.equal(response.status, 200);
  assert.ok(db.calls.some((call) => call.sql.includes("INSERT INTO admin_audit_logs")));
});
