const { toCents } = require("../../utils/money");

function dateWindow(query = {}, offset = 0) {
  const params = [];
  const period = String(query.period || query.range || "").toLowerCase();
  const now = new Date();
  const year = Number(query.year || now.getUTCFullYear());
  const month = Number(query.month || now.getUTCMonth() + 1);
  const quarter = Number(query.quarter || 1);
  let start = query.dateFrom || query.startDate;
  let end = query.dateTo || query.endDate || query.asOfDate;

  if (!start && !end) {
    if (period === "year" && Number.isFinite(year)) {
      start = `${year}-01-01`;
      end = `${year}-12-31`;
    } else if (period === "quarter" && Number.isFinite(year) && Number.isFinite(quarter)) {
      const startMonth = (Math.max(1, Math.min(4, quarter)) - 1) * 3 + 1;
      start = dateString(year, startMonth, 1);
      end = dateString(year, startMonth + 3, 0);
    } else if (period === "month" && Number.isFinite(year) && Number.isFinite(month)) {
      start = dateString(year, month, 1);
      end = dateString(year, month + 1, 0);
    } else if (["ytd", "year_to_date"].includes(period)) {
      start = `${year}-01-01`;
      end = year === now.getUTCFullYear() ? now.toISOString().slice(0, 10) : `${year}-12-31`;
    }
  }

  if (start) {
    params.push(start);
  }
  const startSql = params.length ? `$${offset + params.length}::date` : "'1900-01-01'::date";

  if (end) {
    params.push(end);
  }
  const endSql = params.length > (start ? 1 : 0)
    ? `($${offset + params.length}::date + INTERVAL '1 day')`
    : "NOW()";

  return { startSql, endSql, params, startDate: start || null, endDate: end || null };
}

function dateString(year, month, day) {
  return new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10);
}

async function getTrialBalance(db, businessId, query = {}) {
  const window = dateWindow(query, 1);
  const result = await db.query(
    `
    SELECT
      chart_of_accounts.id AS account_id,
      chart_of_accounts.name AS account_name,
      chart_of_accounts.type AS account_type,
      chart_of_accounts.subtype,
      COALESCE(SUM(ledger_entries.debit), 0)::numeric AS debit_total,
      COALESCE(SUM(ledger_entries.credit), 0)::numeric AS credit_total
    FROM chart_of_accounts
    LEFT JOIN ledger_entries
      ON ledger_entries.account_id = chart_of_accounts.id
      AND ledger_entries.business_id = chart_of_accounts.business_id
      AND ledger_entries.created_at >= ${window.startSql}
      AND ledger_entries.created_at < ${window.endSql}
    WHERE chart_of_accounts.business_id = $1
    GROUP BY chart_of_accounts.id, chart_of_accounts.name, chart_of_accounts.type, chart_of_accounts.subtype
    ORDER BY chart_of_accounts.type, chart_of_accounts.name;
    `,
    [businessId, ...window.params]
  );

  const accounts = result.rows.map((row) => {
    const debit = Number(row.debit_total || 0);
    const credit = Number(row.credit_total || 0);
    const net = debit - credit;
    const normalBalance = ["asset", "expense", "cogs"].includes(row.account_type) ? "debit" : "credit";
    return {
      accountId: row.account_id,
      accountName: row.account_name,
      accountType: row.account_type,
      normalBalance,
      statementMapping: mapStatement(row.account_type),
      debitBalance: debit,
      debitBalanceCents: toCents(debit),
      creditBalance: credit,
      creditBalanceCents: toCents(credit),
      netBalance: normalBalance === "debit" ? net : -net,
      netBalanceCents: toCents(normalBalance === "debit" ? net : -net),
      normalBalanceOk: (normalBalance === "debit" ? net : -net) >= 0,
    };
  });
  const totalDebits = accounts.reduce((sum, row) => sum + row.debitBalance, 0);
  const totalCredits = accounts.reduce((sum, row) => sum + row.creditBalance, 0);

  return {
    accounts,
    totalDebits,
    totalDebitsCents: toCents(totalDebits),
    totalCredits,
    totalCreditsCents: toCents(totalCredits),
    isBalanced: Math.abs(totalDebits - totalCredits) < 0.01,
    warnings: Math.abs(totalDebits - totalCredits) < 0.01 ? [] : ["Trial balance debits do not equal credits."],
  };
}

function mapStatement(type) {
  if (type === "asset" || type === "liability" || type === "equity") return "balance_sheet";
  if (type === "income" || type === "expense" || type === "cogs") return "profit_loss";
  return "unmapped";
}

function assertBalancedJournal(lines) {
  if (!Array.isArray(lines) || lines.length < 2) {
    const error = new Error("journal entry must include at least two lines");
    error.statusCode = 400;
    throw error;
  }
  const debitTotal = lines.reduce((sum, line) => sum + Number(line.debit || 0), 0);
  const creditTotal = lines.reduce((sum, line) => sum + Number(line.credit || 0), 0);
  if (debitTotal <= 0 || creditTotal <= 0) {
    const error = new Error("journal entry must include at least one debit and one credit");
    error.statusCode = 400;
    throw error;
  }
  if (Math.abs(debitTotal - creditTotal) > 0.01) {
    const error = new Error("debits must equal credits");
    error.statusCode = 400;
    error.publicCode = "UNBALANCED";
    throw error;
  }
}

async function createJournalEntry(queryable, businessId, body, adminId) {
  assertBalancedJournal(body.lines);
  const date = body.date || new Date().toISOString().slice(0, 10);
  const memo = body.memo || "Admin journal entry";
  const sourceType = body.sourceType || "admin_adjustment";

  const journal = await queryable.query(
    `
    INSERT INTO transactions (business_id, raw_message, intent, amount, description, category, source, created_at)
    VALUES ($1, $2, 'journal_entry', 0, $3, 'admin_adjustment', $4, $5::timestamp)
    RETURNING *;
    `,
    [businessId, memo, memo, sourceType, date]
  );
  const transaction = journal.rows[0];
  const entries = [];
  for (const line of body.lines) {
    const inserted = await queryable.query(
      `
      INSERT INTO ledger_entries (business_id, transaction_id, account_id, debit, credit, description, created_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7::timestamp)
      RETURNING *;
      `,
      [
        businessId,
        transaction.id,
        Number(line.accountId),
        Number(line.debit || 0),
        Number(line.credit || 0),
        line.memo || memo,
        date,
      ]
    );
    entries.push(inserted.rows[0]);
  }
  await queryable.query(
    `
    INSERT INTO admin_journal_entries (business_id, transaction_id, created_by_admin_id, reason)
    VALUES ($1, $2, $3, $4);
    `,
    [businessId, transaction.id, adminId || null, body.reason]
  );
  return { journalEntry: transaction, ledgerEntries: entries, createdBy: adminId };
}

async function runDataQualityChecks(db, businessId) {
  const [trialBalance, missingLedger, orphanLedger, oldReviews] = await Promise.all([
    getTrialBalance(db, businessId),
    db.query(
      `
      SELECT COUNT(*)::int AS count
      FROM transactions
      WHERE business_id = $1
        AND deleted_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM ledger_entries
          WHERE ledger_entries.transaction_id = transactions.id
            AND ledger_entries.business_id = transactions.business_id
        );
      `,
      [businessId]
    ),
    db.query(
      `
      SELECT COUNT(*)::int AS count
      FROM ledger_entries
      WHERE business_id = $1
        AND transaction_id IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM transactions
          WHERE transactions.id = ledger_entries.transaction_id
            AND transactions.business_id = ledger_entries.business_id
        );
      `,
      [businessId]
    ),
    db.query(
      `
      SELECT COUNT(*)::int AS count
      FROM transactions
      WHERE business_id = $1
        AND deleted_at IS NULL
        AND needs_followup = true
        AND created_at < NOW() - INTERVAL '7 days';
      `,
      [businessId]
    ),
  ]);

  const issues = [];
  if (!trialBalance.isBalanced) issues.push({ key: "trial_balance_imbalance", severity: "critical", details: trialBalance.warnings });
  if (Number(missingLedger.rows[0]?.count || 0) > 0) issues.push({ key: "transactions_without_ledger_entries", severity: "critical", count: Number(missingLedger.rows[0].count) });
  if (Number(orphanLedger.rows[0]?.count || 0) > 0) issues.push({ key: "ledger_entries_without_transactions", severity: "warning", count: Number(orphanLedger.rows[0].count) });
  if (Number(oldReviews.rows[0]?.count || 0) > 0) issues.push({ key: "old_review_items", severity: "warning", count: Number(oldReviews.rows[0].count) });

  return { businessId, score: Math.max(0, 100 - issues.length * 20), issues };
}

module.exports = { dateWindow, getTrialBalance, assertBalancedJournal, createJournalEntry, runDataQualityChecks };
