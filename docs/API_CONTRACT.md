# Kyakya Admin API Contract

This document is the frontend-facing contract for `kyakya-admin-api`.

Base URL:

```text
http://localhost:4000/admin
```

The Admin API connects to the existing Kyakya Postgres database. It does not duplicate customer data and does not expose admin-only data through customer-facing APIs.

## Contract Rules

- All `/admin/*` routes require an admin JWT except `POST /admin/auth/login`.
- Send admin JWTs with `Authorization: Bearer <token>`.
- Customer app JWTs are rejected because admin tokens must include `kind: "admin"`.
- Mutating routes require a non-empty `reason` in the JSON body unless documented otherwise.
- Mutating routes create `admin_audit_logs`.
- Successful responses are JSON.
- Errors use:

```json
{
  "error": {
    "code": "FORBIDDEN",
    "message": "admin permission not permitted",
    "details": {}
  },
  "meta": {
    "requestId": "..."
  }
}
```

- Server errors are masked with a safe fallback message.
- Every response includes an `x-request-id` response header. Frontends should include this in support/debug reports.

Common error cases:

- `400`: invalid path parameter, invalid enum, invalid number, missing required body field, or unbalanced journal entry.
- `REASON_REQUIRED`: state-changing admin mutation did not include a non-empty reason.
- `UNBALANCED`: journal/posting lines do not balance.
- `FORBIDDEN_ROLE`: admin role is not allowed to perform a high-risk posting action.
- `401`: missing or invalid admin token.
- `403`: customer token, inactive admin account, missing role permission, or high-risk accounting action without approval.
- `404`: requested admin/business/accounting resource was not found.
- `500`: backend failure, returned as a masked fallback message.

## Pagination

Paginated endpoints use:

```text
?page=1&limit=25
```

Limits are clamped to `1..250`.

Paginated responses use:

```json
{
  "page": 1,
  "limit": 25,
  "total": 0,
  "items": []
}
```

## Roles

Supported roles:

- `super_admin`
- `founder_admin`
- `accounting_lead`
- `bookkeeper`
- `support_admin`
- `billing_admin`
- `engineering_admin`
- `qa_admin`
- `read_only_admin`

`super_admin` has all permissions. `read_only_admin` has view-only permissions. Bookkeepers can resolve simple accounting reviews but cannot post high-risk items without lead/super-admin approval.

## Auth

### POST `/admin/auth/login`

Body:

```json
{
  "email": "admin@kyakya.local",
  "password": "strong-password"
}
```

Response:

```json
{
  "data": {
    "id": "admin_1",
    "numericId": 1,
    "email": "admin@kyakya.local",
    "name": "Admin",
    "role": "super_admin",
    "avatar": null,
    "permissions": [],
    "token": "jwt"
  },
  "meta": {
    "requestId": "...",
    "generatedAt": "..."
  }
}
```

### GET `/admin/auth/me`

Response:

```json
{ "admin": { "id": 1, "email": "admin@kyakya.local", "role": "super_admin" } }
```

### POST `/admin/auth/logout`

Response:

```json
{ "ok": true }
```

Logout is currently stateless. The frontend should discard the token.

### GET `/admin/me`

Lovable-facing alias for the authenticated admin identity.

Response:

```json
{
  "data": {
    "id": "admin_3",
    "numericId": 3,
    "name": "Admin",
    "email": "admin@kyakya.local",
    "role": "accounting_lead",
    "avatar": null,
    "permissions": ["accounting_reviews:view"]
  },
  "meta": {
    "requestId": "...",
    "generatedAt": "..."
  }
}
```

## Admin Users

### GET `/admin/admin-users`

Permission: `admin_users:view`

Response: paginated `admin_users` without password hashes.

### POST `/admin/admin-users`

Permission: `admin_users:manage`

Body:

```json
{
  "reason": "Invite accounting lead",
  "email": "lead@kyakya.local",
  "name": "Accounting Lead",
  "role": "accounting_lead",
  "status": "invited",
  "password": "optional-minimum-12"
}
```

Response: created admin user without password hash.

### PATCH `/admin/admin-users/:adminId`

Permission: `admin_users:manage`

Body:

```json
{
  "reason": "Role correction",
  "role": "support_admin",
  "status": "active",
  "name": "Support Admin"
}
```

Response: updated admin user.

## Dashboard

### GET `/admin/summary`

Permission: `dashboard:view`

Response shape:

```json
{
  "totalBusinesses": 0,
  "activeBusinesses": 0,
  "newBusinessesThisMonth": 0,
  "paidBusinesses": 0,
  "freeBusinesses": 0,
  "pilotBusinesses": 0,
  "churnedBusinesses": 0,
  "suspendedBusinesses": 0,
  "mrr": 0,
  "mrrCents": 0,
  "currency": "USD",
  "bookkeptValueUsdCents": 0,
  "totalTransactionVolume": 0,
  "totalTransactionVolumeCents": 0,
  "transactionsRecordedCount": 0,
  "totalTransactionsProcessed": 0,
  "openReviews": 0,
  "openReviewItems": 0,
  "failedUploads": 0,
  "dataIssues": 0,
  "businessesWithDataQualityIssues": 0,
  "businessesOverPlanLimits": 0,
  "accountingAlerts": [],
  "recentBusinesses": [],
  "recentReviewItems": [],
  "recentAdminActions": [],
  "systemStatus": { "api": "ok", "database": "ok" },
  "systemHealth": { "api": "ok", "database": "ok" },
  "meta": { "requestId": "...", "generatedAt": "..." }
}
```

The response also includes a Lovable-compatible `data` copy and `meta`. Money rollups include `mrrCents`, `currency`, `bookkeptValueUsdCents`, and `totalTransactionVolumeCents`.

### GET `/admin/summary/series`

Permission: `dashboard:view`

Query params:

- `metric`: `businesses`, `mrr`, `bookkept_value`, `transactions`, `reviews`, `failed_uploads`, `data_issues`
- `range`: `7d`, `30d`, `90d`, `12m`

Response:

```json
{
  "data": [
    { "date": "2026-05-01", "value": 12345, "valueCents": 1234500 }
  ],
  "meta": {
    "metric": "bookkept_value",
    "range": "30d",
    "currency": "USD",
    "requestId": "...",
    "generatedAt": "..."
  }
}
```

## Businesses

### GET `/admin/businesses`

Permission: `businesses:view`

Query params:

- `search`
- `plan`
- `status`
- `industry`
- `subscriptionStatus`
- `dataHealthStatus`
- `isPilot`
- `isDemo`
- `page`
- `limit`
- `sortBy`
- `sortDirection`

Response: paginated businesses with owner/subscription fields.

### GET `/admin/businesses/:businessId`

Permission: `businesses:view`

Response:

```json
{
  "business": {},
  "owner": {},
  "users": [],
  "subscription": {},
  "usage": {},
  "financialSnapshot": {},
  "transactionSummary": {},
  "ledgerStatus": {},
  "openReviews": [],
  "dataQualityScore": null,
  "recentActivity": [],
  "recentAIClassifications": [],
  "recentUploads": []
}
```

Some arrays may be empty if the corresponding source table is not configured yet.

### GET `/admin/businesses/:businessId/overview`

Permission: `businesses:view`

Response is wrapped in `data`/`meta` and also preserves root compatibility fields. The canonical `data` shape includes:

```json
{
  "data": {
    "business": {},
    "subscription": {},
    "usage": {},
    "recentActivity": [],
    "transactionCount": 0,
    "reviewCount": 0,
    "openReviewCount": 0,
    "mrrCents": 0,
    "currency": "USD",
    "dataHealthScore": 100,
    "ledgerStatus": "balanced",
    "lastActiveAt": null,
    "bookkeptValueCents": 0,
    "bookkeptValueUsdCents": 0,
    "failedUploadCount": 0,
    "dataQualityIssueCount": 0
  },
  "meta": { "requestId": "...", "generatedAt": "..." }
}
```

### Frontend Alias Routes

These aliases exist for `kyakya-admin-hub` naming:

- `GET /admin/businesses/:businessId/journals`
- `GET /admin/businesses/:businessId/chart-of-accounts`
- `GET /admin/businesses/:businessId/reports`
- `GET /admin/businesses/:businessId/report-debugger`
- `GET /admin/businesses/:businessId/chat`
- `GET /admin/businesses/:businessId/audit`

### GET `/admin/businesses/:businessId/users`

Permission: `users:view`

Response:

```json
{ "items": [] }
```

### GET `/admin/businesses/:businessId/notes`

Permission: `support:view`

Response: paginated `admin_notes`.

### POST `/admin/businesses/:businessId/notes`

Permission: `support:manage`

Body:

```json
{
  "reason": "Support context",
  "note": "Customer asked about bank import timing."
}
```

Response: created note.

## Subscriptions, Plans, Usage

### GET `/admin/businesses/:businessId/subscription`

Permission: `subscriptions:view`

Response: subscription row or free/inactive fallback.

### PATCH `/admin/businesses/:businessId/subscription`

Permission: `subscriptions:manage`

Body:

```json
{
  "reason": "Manual plan correction",
  "plan": "kyakya_pro",
  "status": "active",
  "billingCycle": "monthly"
}
```

Plan keys:

- `free`
- `kyakya_plus`
- `kyakya_pro`
- `kyakya_pro_plus`

`kyakya_pro` and `kyakya_pro_plus` use unlimited limits represented as `null`.

### GET `/admin/businesses/:businessId/usage`

Permission: `usage:view`

Response:

```json
{
  "businessId": 1,
  "plan": "kyakya_pro",
  "usage": {
    "transactions": 100,
    "volume": 158256.74,
    "askKyakya": null,
    "uploads": null,
    "reportGeneration": null
  },
  "limits": {
    "max_transactions": null,
    "max_volume": null
  },
  "usagePercentage": {
    "transactions": null,
    "volume": null
  },
  "overLimit": false
}
```

### GET `/admin/subscriptions`

Permission: `subscriptions:view`

Query params: `plan`, `status`, `search`, `page`, `limit`.

Response: paginated subscription rows with `business_name` and `owner_email`.

### GET `/admin/plans`

Permission: `subscriptions:view`

Response:

```json
{ "plans": [{ "key": "kyakya_pro", "limits": { "max_transactions": null, "max_volume": null } }] }
```

### GET `/admin/usage`

Permission: `usage:view`

Response: paginated business usage rows.

## Transactions, Ledger, Accounts

### GET `/admin/businesses/:businessId/transactions`

Permission: `ledger:view`

Query params:

- `search`
- `dateFrom`
- `dateTo`
- `category`
- `sourceType`
- `reviewStatus`
- `ledgerStatus`
- `minAmount`
- `maxAmount`
- `page`
- `limit`

Response: paginated transaction summaries:

```json
{
  "id": 1,
  "date": "2026-05-01T00:00:00.000Z",
  "amount": 100,
  "direction": "in",
  "description": "Payment",
  "counterparty": "Customer",
  "category": "revenue",
  "sourceType": "chat",
  "reviewStatus": "reviewed",
  "ledgerStatus": "posted",
  "createdFrom": "income",
  "createdAt": "2026-05-01T00:00:00.000Z"
}
```

### GET `/admin/businesses/:businessId/transactions/:transactionId`

Permission: `ledger:view`

Response:

```json
{
  "transaction": {},
  "originalInput": {},
  "aiInterpretation": {},
  "finalCategory": "revenue",
  "sourceDocument": null,
  "ledgerEntries": [],
  "financialStatementImpact": [],
  "auditHistory": []
}
```

### GET `/admin/businesses/:businessId/ledger`

Permission: `ledger:view`

Query params:

- `accountId`
- `dateFrom`
- `dateTo`
- `sourceType`
- `debitCredit`
- `reportCategory`
- `page`
- `limit`

Response: paginated ledger entries with account metadata. Money fields include legacy decimal values plus canonical integer cents:

- `debitCents`
- `creditCents`
- `amountCents` where applicable
- `currency`

### GET `/admin/businesses/:businessId/accounts`

Permission: `chart_of_accounts:view`

Response:

```json
{ "items": [] }
```

## Journal Entries

### GET `/admin/businesses/:businessId/journal-entries`

Permission: `journal_entries:view`

Response: recent journal entries. Journal and line payloads include canonical `amountCents`, `debitCents`, `creditCents`, and `currency` fields where applicable.

### POST `/admin/businesses/:businessId/journal-entries`

Permission: `journal_entries:create`

Body:

```json
{
  "reason": "Correction",
  "date": "2026-05-01",
  "memo": "Admin adjustment",
  "sourceType": "admin_adjustment",
  "sourceId": null,
  "lines": [
    { "accountId": 1, "debit": 100, "credit": 0, "memo": "Debit line" },
    { "accountId": 2, "debit": 0, "credit": 100, "memo": "Credit line" }
  ]
}
```

Rules:

- At least one debit line and one credit line.
- Total debits must equal total credits.
- Posted entries are immutable and reversed with a reversal endpoint.

Response:

```json
{
  "journalEntry": {},
  "ledgerEntries": []
}
```

### GET `/admin/businesses/:businessId/journal-entries/:journalId`

Permission: `journal_entries:view`

Response:

```json
{ "journalEntry": {}, "ledgerEntries": [] }
```

### POST `/admin/businesses/:businessId/journal-entries/:journalId/reverse`

Permission: `journal_entries:reverse`

Body:

```json
{ "reason": "Wrong account selected" }
```

Response:

```json
{ "reversal": { "journalEntry": {}, "ledgerEntries": [] } }
```

## Trial Balance and Reports

### GET `/admin/businesses/:businessId/trial-balance`

Permission: `trial_balance:view`

Query params:

- `dateFrom`
- `dateTo`
- `asOfDate`

Response:

```json
{
  "accounts": [],
  "totalDebits": 0,
  "totalDebitsCents": 0,
  "totalCredits": 0,
  "totalCreditsCents": 0,
  "isBalanced": true,
  "warnings": []
}
```

Each account row includes `debitBalanceCents`, `creditBalanceCents`, `netBalanceCents`, and `normalBalanceOk` when the normal balance can be evaluated.

### GET `/admin/businesses/:businessId/reports/profit-loss`

Permission: `reports:view`

### GET `/admin/businesses/:businessId/reports/balance-sheet`

Permission: `reports:view`

### GET `/admin/businesses/:businessId/reports/cash-flow`

Permission: `reports:view`

### GET `/admin/businesses/:businessId/reports/ratios`

Permission: `reports:view`

Reports return `data`/`meta` and preserve compatibility root fields. Report lines include canonical `amountCents`, `accounts`, `formula`, `ledgerEntryIds`, `sourceTransactionIds`, and `reconciled` where available. Ratios avoid `NaN`/`Infinity`; unavailable ratios return `null`/`N/A`, and ratio payloads include `numeratorCents` and `denominatorCents`.

### GET `/admin/businesses/:businessId/ratios`

Permission: `reports:view`

Report query params:

- `period`
- `year`
- `month`
- `quarter`
- `dateFrom`
- `dateTo`

Reports are calculated in the backend from ledger/accounting tables. Frontends should render returned sections/lines/totals and should not recalculate accounting totals.

### GET `/admin/businesses/:businessId/reports/debugger`

Permission: `reports:debug`

Query params:

- `statement`
- `period`
- `year`
- `month`
- `quarter`
- `dateFrom`
- `dateTo`
- `lineKey`

Response includes formula, line item details, accounts included, ledger entries included, transactions included, reconciliation status, and raw calculation details.

## Accounting Ops

### GET `/admin/accounting-ops/summary`

Permission: `accounting_reviews:view`

Response:

```json
{
  "assignedToMe": 0,
  "newReviews": 0,
  "lowConfidenceItems": 0,
  "waitingOnCustomer": 0,
  "readyToPost": 0,
  "postedToday": 0,
  "averageKyakyaConfidence": 0,
  "averageResolutionTime": 0,
  "escalatedItems": 0,
  "pendingLeadApproval": 0,
  "rulesCreatedThisWeek": 0,
  "topReviewReasons": [],
  "recentInterventions": []
}
```

### GET `/admin/accounting-ops/reviews`

Permission: `accounting_reviews:view`

Query params: `businessId`, `confidenceBand`, `status`, `assignedToMe`, `page`, `limit`.

Response: paginated `accounting_review_items`.

Review lists are server-filtered to `routingTarget = "back_office"` for Accounting Ops queues. Customer-routed follow-up items are excluded unless their routing target has returned to back-office attention.

### GET `/admin/accounting-ops/reviews/:reviewId`

Permission: `accounting_reviews:view`

Response:

```json
{
  "review": {},
  "interventions": [],
  "clarifications": []
}
```

### PATCH `/admin/accounting-ops/reviews/:reviewId/assign`

Permission: `accounting_reviews:assign`

Body:

```json
{
  "reason": "Taking queue item",
  "assignedAdminId": 4
}
```

Response: updated review.

### PATCH `/admin/accounting-ops/reviews/:reviewId/status`

Permission: `accounting_reviews:resolve`

Body:

```json
{
  "reason": "Lead approved",
  "status": "ready_to_post"
}
```

High-risk reviews require `accounting_reviews:approve_high_risk` to move to `ready_to_post`.

### POST `/admin/accounting-ops/reviews/:reviewId/clarification`

Permission: `accounting_reviews:resolve`

Body:

```json
{
  "reason": "Need payment method",
  "draftedQuestion": "Was this paid by card or cash?",
  "finalQuestion": "Was this paid by card or cash?"
}
```

Response:

```json
{
  "review": {},
  "clarification": {},
  "intervention": {},
  "deliveryStatus": "not_configured"
}
```

No SMS is sent yet.

### POST `/admin/accounting-ops/reviews/:reviewId/resolve`

Permission: `accounting_reviews:resolve`

Body:

```json
{
  "reason": "Resolved without posting",
  "decision": {}
}
```

Response: updated review.

### POST `/admin/accounting-ops/reviews/:reviewId/post`

Permission: `accounting_reviews:post`

Body:

```json
{
  "reason": "Post reviewed entry",
  "date": "2026-05-01",
  "memo": "Posting from review",
  "lines": [
    { "accountId": 1, "debit": 100 },
    { "accountId": 2, "credit": 100 }
  ]
}
```

Response:

```json
{
  "review": {},
  "posted": {
    "journalEntry": {},
    "ledgerEntries": []
  }
}
```

The system never claims posting succeeded unless journal/ledger records were created.

Posting rejects unbalanced entries with `UNBALANCED`. High-risk reviews are blocked with `FORBIDDEN_ROLE` unless the admin has lead/super-admin approval permission.

### POST `/admin/accounting-ops/reviews/:reviewId/interventions`

Permission: `accounting_reviews:resolve`

Body:

```json
{
  "reason": "Changed treatment",
  "interventionType": "changed_accounting_treatment",
  "humanDecision": {}
}
```

Response: created intervention.

### POST `/admin/accounting-ops/interventions`

Permission: `accounting_reviews:resolve`

Global alias used by Admin Hub. Body requires `reason`, `reviewItemId`, `interventionType` or `type`, and optional `humanDecision`.

### Queue Shortcuts

All require `accounting_reviews:view` and return paginated review/intervention data:

- `GET /admin/accounting-ops/low-confidence`
- `GET /admin/accounting-ops/clarifications`
- `GET /admin/accounting-ops/ready-to-post`
- `GET /admin/accounting-ops/interventions`
- `GET /admin/accounting-ops/confidence-monitor`

### Business Memory

#### GET `/admin/accounting-ops/business-memory`

Permission: `business_memory:view`

Query params: `businessId`, `page`, `limit`.

#### POST `/admin/accounting-ops/business-memory`

Permission: `business_memory:manage`

Body:

```json
{
  "reason": "Repeat vendor rule",
  "businessId": 1,
  "ruleName": "Square deposits",
  "triggerType": "vendor",
  "triggerValue": "Square",
  "accountingTreatment": {}
}
```

#### PATCH `/admin/accounting-ops/business-memory/:ruleId`

Permission: `business_memory:manage`

Body:

```json
{
  "reason": "Deactivate stale rule",
  "status": "disabled",
  "accountingTreatment": {}
}
```

### Industry Playbooks

#### GET `/admin/accounting-ops/industry-playbooks`

Permission: `industry_playbooks:view`

Query params: `industry`, `page`, `limit`.

#### POST `/admin/accounting-ops/industry-playbooks/suggestions`

Permission: `industry_playbooks:manage`

Body:

```json
{
  "reason": "Observed nail salon pattern",
  "industry": "Nail salon",
  "suggestedRuleName": "Gift card liability",
  "suggestedRule": {}
}
```

### GET `/admin/accounting-ops/data-quality`

Permission: `data_quality:view`

Response:

```json
{
  "staleAssignedReviews": 0,
  "lowConfidenceItems": 0,
  "pendingLeadApproval": 0
}
```

## Internal Ask Kyakya

### POST `/admin/internal-ask-kyakya`

Permission: `ai_supervision:chat`

Body:

```json
{
  "message": "How should this review be treated?",
  "businessId": 1,
  "reviewItemId": 1,
  "context": {}
}
```

`question` is accepted as an alias for `message`, and `contextReviewId` is accepted as an alias for `reviewItemId`. Unlike posting/review mutations, this route does not require a user-entered reason; the backend records an internal audit reason when none is provided.

Response:

```json
{
  "adminMessage": {},
  "assistantMessage": {},
  "aiServiceStatus": "not_configured"
}
```

The endpoint stores chat messages. It does not take accounting action.

## Reviews

### GET `/admin/reviews`

Permission: `accounting_reviews:view`

Query params: `businessId`, `status`, `page`, `limit`.

### GET `/admin/businesses/:businessId/reviews`

Permission: `accounting_reviews:view`

Response: paginated transaction review rows.

### PATCH `/admin/reviews/:reviewId`

Permission: `accounting_reviews:resolve`

Body:

```json
{
  "reason": "Receipt confirmed",
  "action": "change_category",
  "category": "supplies"
}
```

Supported actions:

- `approve`
- `change_category`
- `assign_reviewer`
- `ask_customer_clarification`
- `mark_reviewed`
- `reopen`

## AI, Chat, Classification

### GET `/admin/businesses/:businessId/chat-logs`

Permission: `ai_reasoning:view`

Response:

```json
{ "items": [] }
```

### GET `/admin/businesses/:businessId/ai-reasoning`

Permission: `ai_reasoning:view`

Response:

```json
{ "items": [] }
```

### GET `/admin/classification-rules`

Permission: `industry_playbooks:view`

### POST `/admin/classification-rules`

Permission: `industry_playbooks:manage`

Body requires `reason` and accepts classification rule fields. Response is the created row.

### PATCH `/admin/classification-rules/:ruleId`

Permission: `industry_playbooks:manage`

Body requires `reason` and accepts mutable classification rule fields. Response is the updated row.

## Uploads

### GET `/admin/businesses/:businessId/uploads`

Permission: `uploads:view`

If uploads are not configured:

```json
{ "status": "not_configured", "items": [] }
```

### GET `/admin/uploads/:uploadId`

Permission: `uploads:view`

If uploads are not configured:

```json
{ "id": "1", "status": "not_configured" }
```

### POST `/admin/uploads/:uploadId/retry`

Permission: `uploads:retry`

Body:

```json
{ "reason": "Retry failed upload" }
```

Response:

```json
{ "status": "queued", "uploadId": 1 }
```

## Activity and Audit

### GET `/admin/activity`

Permission: `activity:view`

Response: paginated activity rows.

### GET `/admin/businesses/:businessId/activity`

Permission: `activity:view`

Response: paginated activity rows for one business.

### GET `/admin/audit`

Permission: `audit_logs:view`

Response: paginated `admin_audit_logs`.

### GET `/admin/businesses/:businessId/audit-log`

Permission: `audit_logs:view`

Response: paginated audit logs for one business.

## Data Quality

### GET `/admin/data-quality`

Permission: `data_quality:view`

Query params: `businessId`, `status`, `severity`, `page`, `limit`.

Response: paginated stored `data_quality_issues`.

### GET `/admin/businesses/:businessId/data-quality`

Permission: `data_quality:view`

Response: calculated data quality checks for the business.

### POST `/admin/businesses/:businessId/validate-ledger`

Permission: `data_quality:resolve`

Body:

```json
{ "reason": "Monthly admin check" }
```

Response: calculated validation result.

### POST `/admin/businesses/:businessId/recalculate`

Permission: `data_quality:resolve`

Body:

```json
{ "reason": "Recalculate after correction" }
```

Response:

```json
{ "status": "queued", "businessId": 1 }
```

## Demo

### GET `/admin/demo-accounts`

Permission: `demo:view`

Response includes supported demo account types.

### POST `/admin/demo-accounts/:businessId/reset`
### POST `/admin/demo-accounts/:businessId/seed`
### POST `/admin/demo-accounts/:businessId/validate`

Permission: `demo:manage`

Body:

```json
{ "reason": "QA reset" }
```

Response:

```json
{ "status": "queued", "action": "demo.reset", "businessId": 1 }
```

## System Health

### GET `/admin/system-health`

Permission: `system_health:view`

Response:

```json
{
  "requestId": "uuid",
  "apiStatus": "ok",
  "dbStatus": "ok",
  "queueStatus": "not_configured",
  "aiServiceStatus": "not_configured",
  "uploadParserStatus": "ok",
  "errorRate": 0,
  "failedJobs": 0,
  "openDataQualityIssues": 0,
  "slowQueries": [],
  "reportGenerationFailures": 0,
  "appVersion": "0.1.0",
  "environment": "development"
}
```

## Frontend Interpretation Notes

- Treat `not_configured` as a neutral integration status, not as a failed operation.
- Treat `null` plan limits as unlimited.
- Do not infer permissions from role names alone; use `403` responses as the final authority until a permissions endpoint exists.
- Do not recalculate reports in the frontend.
- Show audit reason fields only in audit/history views, not as normal create response content.
- For any raw DB row endpoints, tolerate additional fields. The API may expose more columns as migrations evolve.

## Implemented Route Matrix

This matrix is the full implemented route inventory. Detailed sections above cover the primary frontend MVP endpoints; rows marked as raw rows return existing Kyakya/admin table rows and may include additional DB columns.

| Method | Path | Permission | Params | Body | Response | Common errors / notes |
|---|---|---|---|---|---|---|
| POST | `/admin/auth/login` | Public | none | `email`, `password` | `{ data: AdminUserMeWithToken, meta }` | `400`, `401` |
| GET | `/admin/auth/me` | Authenticated admin | none | none | `{ admin }` | `401`, `403` |
| POST | `/admin/auth/logout` | Authenticated admin | none | none | `{ ok: true }` | Stateless logout |
| GET | `/admin/admin-users` | `admin_users:view` | `page`, `limit` | none | paginated admin users | Password hashes omitted |
| POST | `/admin/admin-users` | `admin_users:manage` | none | `reason`, `email`, optional `name`, `role`, `status`, `password` | created admin user | `password` minimum 12 if provided |
| PATCH | `/admin/admin-users/:adminId` | `admin_users:manage` | `adminId` | `reason`, optional `role`, `status`, `name` | updated admin user | `404` if missing |
| GET | `/admin/summary` | `dashboard:view` | none | none | dashboard summary object | Uses current DB aggregates |
| GET | `/admin/businesses` | `businesses:view` | filters, pagination, sorting | none | paginated businesses | Invalid enum filters return `400` |
| GET | `/admin/businesses/:businessId` | `businesses:view` | `businessId` | none | business detail object | Some arrays may be empty if integrations are absent |
| GET | `/admin/businesses/:businessId/users` | `users:view` | `businessId` | none | `{ items }` | Raw users |
| GET | `/admin/businesses/:businessId/notes` | `support:view` | `businessId`, pagination | none | paginated notes | Raw `admin_notes` |
| POST | `/admin/businesses/:businessId/notes` | `support:manage` | `businessId` | `reason`, `note` | created note | Audited |
| GET | `/admin/businesses/:businessId/subscription` | `subscriptions:view` | `businessId` | none | subscription row/fallback | Free inactive fallback if absent |
| PATCH | `/admin/businesses/:businessId/subscription` | `subscriptions:manage` | `businessId` | `reason`, optional `plan`, `status`, `billingCycle` | updated subscription | Audited |
| GET | `/admin/businesses/:businessId/usage` | `usage:view` | `businessId` | none | usage payload | `null` limits mean unlimited |
| GET | `/admin/businesses/:businessId/transactions` | `ledger:view` | transaction filters, pagination | none | paginated transaction summaries | Safe query filters |
| GET | `/admin/businesses/:businessId/transactions/:transactionId` | `ledger:view` | `businessId`, `transactionId` | none | transaction detail | `404` if missing |
| GET | `/admin/businesses/:businessId/ledger` | `ledger:view` | ledger filters, pagination | none | paginated ledger rows | Raw ledger/account fields |
| GET | `/admin/businesses/:businessId/accounts` | `chart_of_accounts:view` | `businessId` | none | `{ items }` | Raw accounts |
| GET | `/admin/businesses/:businessId/journal-entries` | `journal_entries:view` | `businessId` | none | `{ items }` | Recent journal entries |
| POST | `/admin/businesses/:businessId/journal-entries` | `journal_entries:create` | `businessId` | `reason`, `lines`, optional `date`, `memo`, `sourceType`, `sourceId` | `{ journalEntry, ledgerEntries }` | Debits must equal credits; audited |
| GET | `/admin/businesses/:businessId/journal-entries/:journalId` | `journal_entries:view` | `businessId`, `journalId` | none | `{ journalEntry, ledgerEntries }` | `404` if missing |
| POST | `/admin/businesses/:businessId/journal-entries/:journalId/reverse` | `journal_entries:reverse` | `businessId`, `journalId` | `reason` | reversal payload | Only admin journals can be reversed |
| GET | `/admin/businesses/:businessId/trial-balance` | `trial_balance:view` | date params | none | trial balance object | Backend-calculated |
| GET | `/admin/businesses/:businessId/reports/profit-loss` | `reports:view` | period params | none | report object | Backend-calculated |
| GET | `/admin/businesses/:businessId/reports/balance-sheet` | `reports:view` | period params | none | report object | Backend-calculated |
| GET | `/admin/businesses/:businessId/reports/cash-flow` | `reports:view` | period params | none | report object | Backend-calculated |
| GET | `/admin/businesses/:businessId/reports/ratios` | `reports:view` | period params | none | ratios object | Backend-calculated |
| GET | `/admin/businesses/:businessId/ratios` | `reports:view` | period params | none | ratios object | Alias of report ratios |
| GET | `/admin/businesses/:businessId/reports/debugger` | `reports:debug` | statement/period/line params | none | debugger object | Shows formulas and source rows |
| GET | `/admin/accounting-ops/summary` | `accounting_reviews:view` | none | none | ops summary | Current workload |
| GET | `/admin/accounting-ops/reviews` | `accounting_reviews:view` | filters, pagination | none | paginated review items | Raw `accounting_review_items` |
| GET | `/admin/accounting-ops/reviews/:reviewId` | `accounting_reviews:view` | `reviewId` | none | `{ review, interventions, clarifications }` | `404` if missing |
| PATCH | `/admin/accounting-ops/reviews/:reviewId/assign` | `accounting_reviews:assign` | `reviewId` | `reason`, optional `assignedAdminId` | updated review | Intervention + audit |
| PATCH | `/admin/accounting-ops/reviews/:reviewId/status` | `accounting_reviews:resolve` | `reviewId` | `reason`, `status` | updated review | High-risk ready-to-post needs lead/super permission |
| POST | `/admin/accounting-ops/reviews/:reviewId/clarification` | `accounting_reviews:resolve` | `reviewId` | `reason`, `draftedQuestion`, optional `finalQuestion` | clarification payload | Delivery is `not_configured`; no SMS |
| POST | `/admin/accounting-ops/reviews/:reviewId/resolve` | `accounting_reviews:resolve` | `reviewId` | `reason`, optional `decision` | updated review | Intervention + audit |
| POST | `/admin/accounting-ops/reviews/:reviewId/post` | `accounting_reviews:post` | `reviewId` | `reason`, optional journal fields | `{ review, posted }` | Balanced journal required; high-risk approval enforced |
| POST | `/admin/accounting-ops/reviews/:reviewId/interventions` | `accounting_reviews:resolve` | `reviewId` | `reason`, `interventionType`, optional `humanDecision` | created intervention | Audited |
| GET | `/admin/accounting-ops/low-confidence` | `accounting_reviews:view` | pagination | none | paginated low-confidence reviews | Shortcut |
| GET | `/admin/accounting-ops/clarifications` | `accounting_reviews:view` | pagination | none | paginated clarification reviews | Shortcut |
| GET | `/admin/accounting-ops/ready-to-post` | `accounting_reviews:view` | pagination | none | paginated ready/pending reviews | Shortcut |
| GET | `/admin/accounting-ops/interventions` | `accounting_reviews:view` | `businessId`, pagination | none | paginated interventions | Raw intervention rows |
| GET | `/admin/accounting-ops/confidence-monitor` | `accounting_reviews:view` | none | none | `{ bands }` | Aggregates by confidence band |
| GET | `/admin/accounting-ops/business-memory` | `business_memory:view` | `businessId`, pagination | none | paginated rules | Raw business memory rows |
| POST | `/admin/accounting-ops/business-memory` | `business_memory:manage` | none | `reason`, `businessId`, `ruleName`, `triggerType`, `triggerValue`, optional treatment | created rule | Audited |
| PATCH | `/admin/accounting-ops/business-memory/:ruleId` | `business_memory:manage` | `ruleId` | `reason`, optional `status`, `accountingTreatment` | updated rule | Audited |
| GET | `/admin/accounting-ops/industry-playbooks` | `industry_playbooks:view` | `industry`, pagination | none | paginated suggestions | Raw suggestion rows |
| POST | `/admin/accounting-ops/industry-playbooks/suggestions` | `industry_playbooks:manage` | none | `reason`, `industry`, `suggestedRuleName`, optional `suggestedRule` | created suggestion | Audited |
| GET | `/admin/accounting-ops/data-quality` | `data_quality:view` | none | none | ops quality counters | Aggregate counters |
| POST | `/admin/internal-ask-kyakya` | `ai_supervision:chat` | none | `reason`, `message`, optional context ids | stored chat messages | `aiServiceStatus: not_configured` |
| GET | `/admin/reviews` | `accounting_reviews:view` | `businessId`, `status`, pagination | none | paginated transaction reviews | Customer-facing review source |
| GET | `/admin/businesses/:businessId/reviews` | `accounting_reviews:view` | `businessId`, `status`, pagination | none | paginated transaction reviews | Customer-facing review source |
| PATCH | `/admin/reviews/:reviewId` | `accounting_reviews:resolve` | `reviewId` | `reason`, `action`, optional category fields | updated transaction review | Audited |
| GET | `/admin/businesses/:businessId/chat-logs` | `ai_reasoning:view` | `businessId` | none | `{ items }` | Raw chat messages |
| GET | `/admin/businesses/:businessId/ai-reasoning` | `ai_reasoning:view` | `businessId` | none | `{ items }` | Derived from transactions |
| GET | `/admin/classification-rules` | `industry_playbooks:view` | none | none | `{ items }` | Raw classification rules |
| POST | `/admin/classification-rules` | `industry_playbooks:manage` | none | `reason` plus rule fields | created rule | Audited |
| PATCH | `/admin/classification-rules/:ruleId` | `industry_playbooks:manage` | `ruleId` | `reason` plus mutable fields | updated rule | Audited |
| GET | `/admin/businesses/:businessId/uploads` | `uploads:view` | `businessId` | none | `{ items }` or `not_configured` | Uploads table may be absent |
| GET | `/admin/uploads/:uploadId` | `uploads:view` | `uploadId` | none | upload row or `not_configured` | Uploads table may be absent |
| POST | `/admin/uploads/:uploadId/retry` | `uploads:retry` | `uploadId` | `reason` | queued retry | Audited |
| GET | `/admin/activity` | `activity:view` | pagination | none | paginated activity rows | Currently transaction-backed |
| GET | `/admin/businesses/:businessId/activity` | `activity:view` | `businessId`, pagination | none | paginated business activity | Currently transaction-backed |
| GET | `/admin/audit` | `audit_logs:view` | pagination | none | paginated audit logs | Append-only table |
| GET | `/admin/businesses/:businessId/audit-log` | `audit_logs:view` | `businessId`, pagination | none | paginated business audit logs | Append-only table |
| GET | `/admin/data-quality` | `data_quality:view` | filters, pagination | none | paginated stored issues | Raw `data_quality_issues` |
| GET | `/admin/businesses/:businessId/data-quality` | `data_quality:view` | `businessId` | none | calculated checks | Backend-calculated |
| POST | `/admin/businesses/:businessId/validate-ledger` | `data_quality:resolve` | `businessId` | `reason` | calculated validation | Audited |
| POST | `/admin/businesses/:businessId/recalculate` | `data_quality:resolve` | `businessId` | `reason` | queued status | Audited placeholder |
| GET | `/admin/subscriptions` | `subscriptions:view` | filters, pagination | none | paginated subscriptions | Includes business and owner fields |
| GET | `/admin/plans` | `subscriptions:view` | none | none | `{ plans }` | `null` limits mean unlimited |
| GET | `/admin/usage` | `usage:view` | pagination | none | paginated usage | Monthly transaction/volume usage |
| GET | `/admin/demo-accounts` | `demo:view` | none | none | demo account types | Items currently empty |
| POST | `/admin/demo-accounts/:businessId/reset` | `demo:manage` | `businessId` | `reason` | queued status | Audited placeholder |
| POST | `/admin/demo-accounts/:businessId/seed` | `demo:manage` | `businessId` | `reason` | queued status | Audited placeholder |
| POST | `/admin/demo-accounts/:businessId/validate` | `demo:manage` | `businessId` | `reason` | queued status | Audited placeholder |
| GET | `/admin/system-health` | `system_health:view` | none | none | health object | Queue/AI may be `not_configured` |
