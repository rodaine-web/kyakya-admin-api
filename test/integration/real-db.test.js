process.env.NODE_ENV ||= "test";
process.env.ADMIN_JWT_SECRET ||= "integration-admin-secret";
process.env.CORS_ORIGIN ||= "http://localhost:5173";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const httpMocks = require("node-mocks-http");

const enabled = process.env.RUN_INTEGRATION_TESTS === "1";
let sharedDb = null;

test.after(async () => {
  if (sharedDb?.pool) await sharedDb.pool.end();
});

function db() {
  if (!sharedDb) sharedDb = require("../../src/db");
  return sharedDb;
}

function integrationTest(name, fn) {
  test(name, { skip: enabled ? false : "set RUN_INTEGRATION_TESTS=1 to run real DB integration tests" }, fn);
}

async function request(app, method, url, { token, body } = {}) {
  const req = httpMocks.createRequest({
    method,
    url,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body,
  });
  const res = httpMocks.createResponse({ eventEmitter: EventEmitter });
  await new Promise((resolve, reject) => {
    res.on("end", resolve);
    res.on("error", reject);
    app.handle(req, res, reject);
  });
  return { status: res.statusCode, body: res._getJSONData() };
}

integrationTest("real DB exposes required Kyakya schema", async () => {
  const database = db();
  const tables = [
    "users",
    "businesses",
    "subscriptions",
    "transactions",
    "ledger_entries",
    "chart_of_accounts",
    "admin_users",
    "admin_audit_logs",
    "accounting_review_items",
    "bookkeeper_interventions",
    "customer_clarification_requests",
    "business_memory_rules",
    "industry_playbook_suggestions",
    "internal_kyakya_chats",
  ];

  for (const table of tables) {
    const result = await database.query(
      `
      SELECT 1
      FROM information_schema.tables
      WHERE table_schema = 'public'
        AND table_name = $1;
      `,
      [table]
    );
    assert.equal(result.rows.length, 1, `${table} should exist`);
  }
});

integrationTest("Marc-style business reports calculate from real ledger data", async () => {
  const database = db();
  const accounting = require("../../src/services/accounting");
  const reports = require("../../src/services/reports");

  const businessId = Number(process.env.INTEGRATION_BUSINESS_ID || 1);
  const year = Number(process.env.INTEGRATION_REPORT_YEAR || 2025);
  const query = { period: "year", year };

  const trialBalance = await accounting.getTrialBalance(database, businessId, query);
  assert.ok(Array.isArray(trialBalance.accounts));
  assert.ok(trialBalance.accounts.length > 0, "trial balance should include accounts");
  assert.equal(trialBalance.isBalanced, true, "trial balance should balance");

  const profitLoss = await reports.profitLoss(database, businessId, query);
  assert.ok(Number.isFinite(profitLoss.revenue));
  assert.ok(Number.isFinite(profitLoss.netIncome));
  assert.equal(
    Math.round((profitLoss.revenue - profitLoss.costOfGoodsService - profitLoss.operatingExpenses) * 100) / 100,
    Math.round(profitLoss.netIncome * 100) / 100
  );

  const balanceSheet = await reports.balanceSheet(database, businessId, query);
  assert.ok(Number.isFinite(balanceSheet.totalAssets));
  assert.equal(balanceSheet.isBalanced, true, "balance sheet should balance");

  const ratios = await reports.ratios(database, businessId, query);
  assert.ok(ratios.ratios.length >= 4);
  assert.ok(ratios.ratios.every((ratio) => ratio.value == null || Number.isFinite(ratio.value)));

  const revenueLine = profitLoss.lines.find((line) => line.type === "income");
  if (revenueLine) {
    const drilldown = await reports.lineDrilldown(database, businessId, { ...query, statement: "profit_loss", lineKey: revenueLine.account });
    assert.ok(drilldown.accountsIncluded.length > 0);
    assert.ok(Array.isArray(drilldown.ledgerEntriesIncluded));
    assert.ok(Array.isArray(drilldown.transactionsIncluded));
  }
});

integrationTest("real admin can log in and read summary when credentials are provided", async (context) => {
  const email = process.env.ADMIN_TEST_EMAIL;
  const password = process.env.ADMIN_TEST_PASSWORD;
  if (!email || !password) {
    context.skip("set ADMIN_TEST_EMAIL and ADMIN_TEST_PASSWORD to run admin auth smoke test");
    return;
  }

  const { createApp } = require("../../src/app");
  const app = createApp({ db: db() });
  const login = await request(app, "POST", "/admin/auth/login", { body: { email, password } });
  assert.equal(login.status, 200);
  assert.ok(login.body.data.token);

  const summary = await request(app, "GET", "/admin/summary", { token: login.body.data.token });
  assert.equal(summary.status, 200);
  assert.ok(Number.isFinite(summary.body.totalBusinesses));
});
