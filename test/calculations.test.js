const assert = require("node:assert/strict");
const test = require("node:test");

const accounting = require("../src/services/accounting");
const reports = require("../src/services/reports");

const BUSINESS_ID = 777;

const ledgerFixture = [
  { account_id: 1, account_name: "Cash", name: "Cash", account_type: "asset", type: "asset", subtype: "current", debits: "16500", credits: "2500", debit_total: "16500", credit_total: "2500" },
  { account_id: 2, account_name: "Equipment", name: "Equipment", account_type: "asset", type: "asset", subtype: "fixed", debits: "2000", credits: "0", debit_total: "2000", credit_total: "0" },
  { account_id: 3, account_name: "Owner Contributions", name: "Owner Contributions", account_type: "equity", type: "equity", subtype: null, debits: "0", credits: "10000", debit_total: "0", credit_total: "10000" },
  { account_id: 4, account_name: "Service Revenue", name: "Service Revenue", account_type: "income", type: "income", subtype: null, debits: "0", credits: "1000", debit_total: "0", credit_total: "1000" },
  { account_id: 5, account_name: "Product Sales", name: "Product Sales", account_type: "income", type: "income", subtype: null, debits: "0", credits: "500", debit_total: "0", credit_total: "500" },
  { account_id: 6, account_name: "Cost of Goods Sold", name: "Cost of Goods Sold", account_type: "cogs", type: "cogs", subtype: null, debits: "200", credits: "0", debit_total: "200", credit_total: "0" },
  { account_id: 7, account_name: "Rent Expense", name: "Rent Expense", account_type: "expense", type: "expense", subtype: null, debits: "300", credits: "0", debit_total: "300", credit_total: "0" },
  { account_id: 8, account_name: "Loan Payable", name: "Loan Payable", account_type: "liability", type: "liability", subtype: "current", debits: "0", credits: "5000", debit_total: "0", credit_total: "5000" },
];

function dbForFixture() {
  return {
    async query(sql) {
      if (sql.includes("chart_of_accounts.type = 'asset'") && sql.includes("cash_debits")) {
        return { rows: [{ cash_debits: "16500", cash_credits: "2500" }] };
      }
      if (sql.includes("chart_of_accounts.type IN ('income', 'cogs', 'expense')")) {
        return { rows: ledgerFixture.filter((row) => ["income", "cogs", "expense"].includes(row.type)) };
      }
      return { rows: ledgerFixture };
    },
  };
}

test("deterministic fixture trial balance balances", async () => {
  const trialBalance = await accounting.getTrialBalance(dbForFixture(), BUSINESS_ID, {
    dateFrom: "2026-01-01",
    dateTo: "2026-12-31",
  });

  assert.equal(trialBalance.totalDebits, 19000);
  assert.equal(trialBalance.totalCredits, 19000);
  assert.equal(trialBalance.isBalanced, true);
  assert.equal(trialBalance.warnings.length, 0);
});

test("deterministic fixture reports match expected accounting values", async () => {
  const db = dbForFixture();
  const profitLoss = await reports.profitLoss(db, BUSINESS_ID, { period: "year", year: "2026" });
  const balanceSheet = await reports.balanceSheet(db, BUSINESS_ID, { period: "year", year: "2026" });
  const cashFlow = await reports.cashFlow(db, BUSINESS_ID, { period: "year", year: "2026" });

  assert.equal(profitLoss.revenue, 1500);
  assert.equal(profitLoss.costOfGoodsService, 200);
  assert.equal(profitLoss.grossProfit, 1300);
  assert.equal(profitLoss.operatingExpenses, 300);
  assert.equal(profitLoss.netIncome, 1000);

  assert.equal(cashFlow.cashIn, 16500);
  assert.equal(cashFlow.cashOut, 2500);
  assert.equal(cashFlow.netCashMovement, 14000);

  assert.equal(balanceSheet.totalAssets, 16000);
  assert.equal(balanceSheet.totalLiabilities, 5000);
  assert.equal(balanceSheet.totalEquity, 11000);
  assert.equal(balanceSheet.balanceDifference, 0);
  assert.equal(balanceSheet.isBalanced, true);
});

test("deterministic fixture ratios are denominator-safe and formula-backed", async () => {
  const report = await reports.ratios(dbForFixture(), BUSINESS_ID, { period: "year", year: "2026" });
  const byKey = Object.fromEntries(report.ratios.map((ratio) => [ratio.key, ratio]));

  assert.equal(byKey.gross_margin.value, 1300 / 1500);
  assert.equal(byKey.net_margin.value, 1000 / 1500);
  assert.equal(byKey.current_ratio.value, 14000 / 5000);
  assert.equal(byKey.quick_ratio.value, 14000 / 5000);
  assert.equal(byKey.debt_to_equity.value, 5000 / 11000);
  assert.equal(byKey.return_on_assets.value, 1000 / 16000);
  assert.ok(report.ratios.every((ratio) => ratio.value === null || Number.isFinite(ratio.value)));
});

