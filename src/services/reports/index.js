const { dateWindow } = require("../accounting");
const { toCents } = require("../../utils/money");

async function profitLoss(db, businessId, query = {}) {
  const window = dateWindow(query, 1);
  const result = await db.query(
    `
    SELECT
      chart_of_accounts.type,
      chart_of_accounts.id AS account_id,
      chart_of_accounts.name,
      COALESCE(SUM(ledger_entries.debit), 0)::numeric AS debits,
      COALESCE(SUM(ledger_entries.credit), 0)::numeric AS credits
    FROM chart_of_accounts
    LEFT JOIN ledger_entries
      ON ledger_entries.account_id = chart_of_accounts.id
      AND ledger_entries.business_id = chart_of_accounts.business_id
      AND ledger_entries.created_at >= ${window.startSql}
      AND ledger_entries.created_at < ${window.endSql}
    WHERE chart_of_accounts.business_id = $1
      AND chart_of_accounts.type IN ('income', 'cogs', 'expense')
    GROUP BY chart_of_accounts.type, chart_of_accounts.id, chart_of_accounts.name
    ORDER BY chart_of_accounts.type, chart_of_accounts.name;
    `,
    [businessId, ...window.params]
  );
  const lines = result.rows.map((row) => {
    const amount = row.type === "income"
      ? Number(row.credits || 0) - Number(row.debits || 0)
      : Number(row.debits || 0) - Number(row.credits || 0);
    return reportLine({ accountId: row.account_id, account: row.name, type: row.type, amount });
  });
  const revenue = sum(lines, "income");
  const costOfGoodsService = sum(lines, "cogs");
  const operatingExpenses = sum(lines, "expense");
  const grossProfit = revenue - costOfGoodsService;
  const netIncome = grossProfit - operatingExpenses;
  return {
    statement: "profit_loss",
    formula: "Net income = income - Cost of goods/service - operating expenses",
    revenue,
    revenueCents: toCents(revenue),
    costOfGoodsService,
    costOfGoodsServiceCents: toCents(costOfGoodsService),
    grossProfit,
    grossProfitCents: toCents(grossProfit),
    operatingExpenses,
    operatingExpensesCents: toCents(operatingExpenses),
    netIncome,
    netIncomeCents: toCents(netIncome),
    lines,
    debug: { accountsIncluded: lines },
  };
}

async function balanceSheet(db, businessId, query = {}) {
  const periodWindow = dateWindow(query, 1);
  const window = dateWindow({ asOfDate: query.asOfDate || query.dateTo || query.endDate || periodWindow.endDate }, 1);
  const result = await db.query(
    `
    SELECT
      chart_of_accounts.type,
      chart_of_accounts.id AS account_id,
      chart_of_accounts.name,
      chart_of_accounts.subtype,
      COALESCE(SUM(ledger_entries.debit), 0)::numeric AS debits,
      COALESCE(SUM(ledger_entries.credit), 0)::numeric AS credits
    FROM chart_of_accounts
    LEFT JOIN ledger_entries
      ON ledger_entries.account_id = chart_of_accounts.id
      AND ledger_entries.business_id = chart_of_accounts.business_id
      AND ledger_entries.created_at < ${window.endSql}
    WHERE chart_of_accounts.business_id = $1
      AND chart_of_accounts.type IN ('asset', 'liability', 'equity', 'income', 'expense', 'cogs')
    GROUP BY chart_of_accounts.type, chart_of_accounts.id, chart_of_accounts.name, chart_of_accounts.subtype
    ORDER BY chart_of_accounts.type, chart_of_accounts.name;
    `,
    [businessId, ...window.params]
  );
  const lines = result.rows.map((row) => {
    const debit = Number(row.debits || 0);
    const credit = Number(row.credits || 0);
    const debitNormal = ["asset", "expense", "cogs"].includes(row.type);
    return reportLine({ accountId: row.account_id, account: row.name, type: row.type, subtype: row.subtype, amount: debitNormal ? debit - credit : credit - debit });
  });
  const assets = lines.filter((line) => line.type === "asset");
  const liabilities = lines.filter((line) => line.type === "liability");
  const equityLines = lines.filter((line) => line.type === "equity");
  const retainedEarnings =
    sum(lines, "income") - sum(lines, "expense") - sum(lines, "cogs");
  if (retainedEarnings !== 0) equityLines.push(reportLine({ account: "Retained Earnings", type: "equity", amount: retainedEarnings }));
  const totalAssets = total(assets);
  const totalLiabilities = total(liabilities);
  const totalEquity = total(equityLines);
  return {
    statement: "balance_sheet",
    formula: "Assets = liabilities + equity, with retained earnings from cumulative income less expenses and Cost of goods/service.",
    assets,
    liabilities,
    equity: equityLines,
    totalAssets,
    totalAssetsCents: toCents(totalAssets),
    totalLiabilities,
    totalLiabilitiesCents: toCents(totalLiabilities),
    totalEquity,
    totalEquityCents: toCents(totalEquity),
    balanceDifference: totalAssets - totalLiabilities - totalEquity,
    balanceDifferenceCents: toCents(totalAssets - totalLiabilities - totalEquity),
    isBalanced: Math.abs(totalAssets - totalLiabilities - totalEquity) < 0.01,
  };
}

async function cashFlow(db, businessId, query = {}) {
  const window = dateWindow(query, 1);
  const result = await db.query(
    `
    SELECT
      COALESCE(SUM(ledger_entries.debit), 0)::numeric AS cash_debits,
      COALESCE(SUM(ledger_entries.credit), 0)::numeric AS cash_credits
    FROM ledger_entries
    JOIN chart_of_accounts
      ON chart_of_accounts.id = ledger_entries.account_id
      AND chart_of_accounts.business_id = ledger_entries.business_id
    WHERE ledger_entries.business_id = $1
      AND ledger_entries.created_at >= ${window.startSql}
      AND ledger_entries.created_at < ${window.endSql}
      AND chart_of_accounts.type = 'asset'
      AND LOWER(chart_of_accounts.name) IN (
        'cash',
        'checking account',
        'savings account',
        'cash on hand'
      );
    `,
    [businessId, ...window.params]
  );
  const cashIn = Number(result.rows[0]?.cash_debits || 0);
  const cashOut = Number(result.rows[0]?.cash_credits || 0);
  return {
    statement: "cash_flow",
    formula: "Net cash movement = debit movement in cash accounts - credit movement in cash accounts",
    cashIn,
    cashInCents: toCents(cashIn),
    cashOut,
    cashOutCents: toCents(cashOut),
    netCashMovement: cashIn - cashOut,
    netCashMovementCents: toCents(cashIn - cashOut),
    sourceAccounts: ["Cash", "Checking Account", "Savings Account", "Cash on Hand"],
  };
}

async function ratios(db, businessId, query = {}) {
  const [pl, bs] = await Promise.all([profitLoss(db, businessId, query), balanceSheet(db, businessId, query)]);
  const ratioRows = [
    ratio("gross_margin", "Gross Margin", "gross profit / revenue", pl.grossProfit, pl.revenue, "percent"),
    ratio("net_margin", "Net Profit Margin", "net income / revenue", pl.netIncome, pl.revenue, "percent"),
    ratio("current_ratio", "Current Ratio", "current assets / current liabilities", total(bs.assets.filter((line) => line.subtype !== "fixed")), total(bs.liabilities.filter((line) => line.subtype !== "noncurrent"))),
    ratio("quick_ratio", "Quick Ratio", "(cash + accounts receivable) / current liabilities", quickAssets(bs.assets), total(bs.liabilities.filter((line) => line.subtype !== "noncurrent"))),
    ratio("debt_to_equity", "Debt-to-Equity", "total liabilities / total equity", bs.totalLiabilities, bs.totalEquity),
    ratio("return_on_assets", "Return on Assets", "net income / total assets", pl.netIncome, bs.totalAssets, "percent"),
  ];
  return { period: query, ratios: ratioRows, sourceReportLines: { profitLoss: pl, balanceSheet: bs } };
}

async function lineDrilldown(db, businessId, query = {}) {
  const statement = String(query.statement || "profit_loss");
  const lineKey = String(query.lineKey || "").trim().toLowerCase();
  if (!lineKey) return { accountsIncluded: [], ledgerEntriesIncluded: [], transactionsIncluded: [] };

  const report = statement.includes("balance")
    ? await balanceSheet(db, businessId, query)
    : statement.includes("cash")
      ? await cashFlow(db, businessId, query)
      : await profitLoss(db, businessId, query);
  const lineItems = report.lines || [
    ...(report.assets || []),
    ...(report.liabilities || []),
    ...(report.equity || []),
  ];
  const matching = lineItems.filter((line) => String(line.key || line.account || line.label || "").toLowerCase().includes(lineKey));
  const accountIds = matching.map((line) => line.accountId).filter(Boolean);
  if (!accountIds.length) return { accountsIncluded: matching, ledgerEntriesIncluded: [], transactionsIncluded: [] };

  const window = statement.includes("balance")
    ? dateWindow({ asOfDate: query.asOfDate || query.dateTo || query.endDate || dateWindow(query, 1).endDate }, 2)
    : dateWindow(query, 2);
  const datePredicate = statement.includes("balance")
    ? `ledger_entries.created_at < ${window.endSql}`
    : `ledger_entries.created_at >= ${window.startSql} AND ledger_entries.created_at < ${window.endSql}`;
  const ledger = await db.query(
    `
    SELECT
      ledger_entries.*,
      chart_of_accounts.name AS account_name,
      chart_of_accounts.type AS account_type
    FROM ledger_entries
    JOIN chart_of_accounts ON chart_of_accounts.id = ledger_entries.account_id
    WHERE ledger_entries.business_id = $1
      AND ledger_entries.account_id = ANY($2::int[])
      AND ${datePredicate}
    ORDER BY ledger_entries.created_at DESC, ledger_entries.id DESC
    LIMIT 500;
    `,
    [businessId, accountIds, ...window.params]
  );
  const transactionIds = [...new Set(ledger.rows.map((row) => row.transaction_id).filter(Boolean))];
  const transactions = transactionIds.length
    ? await db.query(
      `
      SELECT *
      FROM transactions
      WHERE business_id = $1
        AND id = ANY($2::int[])
      ORDER BY created_at DESC;
      `,
      [businessId, transactionIds]
    )
    : { rows: [] };

  return {
    accountsIncluded: matching,
    ledgerEntriesIncluded: ledger.rows,
    transactionsIncluded: transactions.rows,
  };
}

function ratio(key, label, formula, numerator, denominator, format = "multiple") {
  const num = Number(numerator);
  const den = Number(denominator);
  const value = Number.isFinite(num) && Number.isFinite(den) && den !== 0 ? num / den : null;
  const whyNa = value == null ? "Denominator is zero, missing, or not applicable for this period." : null;
  return {
    key,
    label,
    formula,
    numerator,
    numeratorCents: Number.isFinite(num) ? toCents(num) : null,
    denominator,
    denominatorCents: Number.isFinite(den) ? toCents(den) : null,
    value,
    displayValue: value == null ? "N/A" : format === "percent" ? `${(value * 100).toFixed(1)}%` : `${value.toFixed(2)}x`,
    status: value == null ? "unknown" : "ok",
    reasonIfNa: whyNa,
    whyNa,
  };
}

function reportLine(line) {
  return {
    ...line,
    amountCents: toCents(line.amount),
    accounts: line.accountId ? [line.accountId] : [],
    formula: line.formula || null,
    ledgerEntryIds: line.ledgerEntryIds || [],
    sourceTransactionIds: line.sourceTransactionIds || [],
    reconciled: line.reconciled ?? null,
  };
}

function sum(lines, type) {
  return lines.filter((line) => line.type === type).reduce((n, line) => n + Number(line.amount || 0), 0);
}

function total(lines) {
  return lines.reduce((n, line) => n + Number(line.amount || 0), 0);
}

function quickAssets(assetLines = []) {
  return assetLines
    .filter((line) => {
      const name = String(line.account || line.name || "").toLowerCase();
      return name.includes("cash") || name.includes("checking") || name.includes("savings") || name.includes("receivable");
    })
    .reduce((n, line) => n + Number(line.amount || 0), 0);
}

module.exports = { profitLoss, balanceSheet, cashFlow, ratios, lineDrilldown };
