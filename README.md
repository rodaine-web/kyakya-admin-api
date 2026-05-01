# kyakya-admin-api

Internal Admin API for Kyakya. This service connects to the existing Kyakya Postgres database and exposes protected `/admin` endpoints for operations, support, billing, accounting, QA, and engineering workflows.

It does not create or use a separate customer database.

## Run

```bash
cp .env.example .env
npm install
npm run dev
```

Base URL:

```text
http://localhost:4000/admin
```

## Required Environment

```text
DATABASE_URL=
ADMIN_JWT_SECRET=
CORS_ORIGIN=
NODE_ENV=
PORT=4000
```

`ADMIN_JWT_SECRET` is required and must be at least 32 characters in production. `CORS_ORIGIN` is also required in production so the API does not silently run with a permissive origin.

## Admin Tables

Run the admin migrations against the existing Kyakya database:

```bash
npm run migrate
```

This applies the SQL files in `migrations/` and adds:

- `admin_users`
- `admin_audit_logs`
- `admin_notes`
- `admin_journal_entries`
- `classification_rules`
- `data_quality_issues`
- `accounting_review_items`
- `bookkeeper_interventions`
- `customer_clarification_requests`
- `business_memory_rules`
- `industry_playbook_suggestions`
- `internal_kyakya_chats`

To verify the expected existing Kyakya tables and admin tables are present:

```bash
npm run check:schema
```

## Bootstrap Admin

After migrations, create or update the first admin user:

```bash
ADMIN_BOOTSTRAP_EMAIL=admin@kyakya.local \
ADMIN_BOOTSTRAP_PASSWORD='replace-with-a-strong-password' \
npm run bootstrap:admin
```

Optional bootstrap variables:

```text
ADMIN_BOOTSTRAP_NAME=
ADMIN_BOOTSTRAP_ROLE=super_admin
```

For local development and smoke tests, use the dev-only creator:

```bash
NODE_ENV=development \
DEV_ADMIN_EMAIL=admin-dev@kyakya.local \
DEV_ADMIN_PASSWORD='replace-with-a-strong-local-password' \
DEV_ADMIN_NAME='Local Dev Admin' \
DEV_ADMIN_ROLE=super_admin \
npm run admin:create-dev
```

Rules:

- Refuses to run unless `NODE_ENV` is `development` or `test`.
- Refuses to run in production.
- Bcrypt-hashes the password.
- Validates the role against Admin Hub roles.
- Does not print the password.

## Security Model

All `/admin/*` routes are protected by `requireAdminAuth` except `/admin/auth/login`.
The auth middleware verifies the JWT, requires `kind: "admin"`, and reloads the admin user from `admin_users`; disabled or deleted admins are rejected even if their token has not expired.

Admin Hub roles:

- `super_admin`
- `founder_admin`
- `accounting_lead`
- `bookkeeper`
- `support_admin`
- `billing_admin`
- `engineering_admin`
- `qa_admin`
- `read_only_admin`

Admin JWTs must include:

```json
{
  "kind": "admin",
  "adminId": 1,
  "email": "admin@kyakya.local",
  "role": "super_admin"
}
```

Customer JWTs do not have `kind: "admin"` and are rejected.

## API Contract Docs

Frontend-facing contract docs live in `docs/`:

- [API contract](docs/API_CONTRACT.md)
- [Frontend integration guide](docs/FRONTEND_INTEGRATION_GUIDE.md)
- [Lovable backend readiness](docs/LOVABLE_BACKEND_READINESS.md)
- [OpenAPI MVP spec](docs/openapi.yaml)
- [Example responses](docs/examples)

## Accounting Rules

- Reports are calculated in backend services from ledger/accounting tables.
- Debits must equal credits for admin journal entries.
- Admin journal entries are written as `admin_adjustment`.
- Admin-created posted entries are reversed by creating an offsetting journal entry and marking the original `admin_journal_entries` row as `reversed`.
- Admin write actions create `admin_audit_logs`.
- `admin_audit_logs` are append-only through a database trigger.
- Dangerous writes require a `reason`.

## Implemented Endpoint Groups

- `POST /admin/auth/login`
- `GET /admin/auth/me`
- `POST /admin/auth/logout`
- `GET/POST /admin/admin-users`
- `PATCH /admin/admin-users/:adminId`
- `GET /admin/summary`
- `GET /admin/businesses`
- `GET /admin/businesses/:businessId`
- `GET /admin/businesses/:businessId/users`
- `GET/POST /admin/businesses/:businessId/notes`
- `GET/PATCH /admin/businesses/:businessId/subscription`
- `GET /admin/businesses/:businessId/usage`
- `GET /admin/businesses/:businessId/transactions`
- `GET /admin/businesses/:businessId/transactions/:transactionId`
- `GET /admin/businesses/:businessId/ledger`
- `GET /admin/businesses/:businessId/accounts`
- `GET/POST /admin/businesses/:businessId/journal-entries`
- `GET /admin/businesses/:businessId/journal-entries/:journalId`
- `POST /admin/businesses/:businessId/journal-entries/:journalId/reverse`
- `GET /admin/businesses/:businessId/trial-balance`
- `GET /admin/businesses/:businessId/reports/profit-loss`
- `GET /admin/businesses/:businessId/reports/balance-sheet`
- `GET /admin/businesses/:businessId/reports/cash-flow`
- `GET /admin/businesses/:businessId/reports/ratios`
- `GET /admin/businesses/:businessId/reports/debugger`
- `GET /admin/accounting-ops/summary`
- `GET /admin/accounting-ops/reviews`
- `GET /admin/accounting-ops/reviews/:reviewId`
- `PATCH /admin/accounting-ops/reviews/:reviewId/assign`
- `PATCH /admin/accounting-ops/reviews/:reviewId/status`
- `POST /admin/accounting-ops/reviews/:reviewId/clarification`
- `POST /admin/accounting-ops/reviews/:reviewId/resolve`
- `POST /admin/accounting-ops/reviews/:reviewId/post`
- `POST /admin/accounting-ops/reviews/:reviewId/interventions`
- `GET /admin/accounting-ops/low-confidence`
- `GET /admin/accounting-ops/clarifications`
- `GET /admin/accounting-ops/ready-to-post`
- `GET /admin/accounting-ops/interventions`
- `GET /admin/accounting-ops/confidence-monitor`
- `GET/POST /admin/accounting-ops/business-memory`
- `PATCH /admin/accounting-ops/business-memory/:ruleId`
- `GET /admin/accounting-ops/industry-playbooks`
- `POST /admin/accounting-ops/industry-playbooks/suggestions`
- `GET /admin/accounting-ops/data-quality`
- `POST /admin/internal-ask-kyakya`
- `GET /admin/reviews`
- `GET /admin/businesses/:businessId/reviews`
- `PATCH /admin/reviews/:reviewId`
- `GET /admin/businesses/:businessId/chat-logs`
- `GET /admin/businesses/:businessId/ai-reasoning`
- `GET/POST/PATCH /admin/classification-rules`
- `GET /admin/businesses/:businessId/uploads`
- `GET /admin/uploads/:uploadId`
- `POST /admin/uploads/:uploadId/retry`
- `GET /admin/activity`
- `GET /admin/businesses/:businessId/activity`
- `GET /admin/audit`
- `GET /admin/businesses/:businessId/audit-log`
- `GET /admin/data-quality`
- `GET /admin/businesses/:businessId/data-quality`
- `POST /admin/businesses/:businessId/validate-ledger`
- `POST /admin/businesses/:businessId/recalculate`
- `GET /admin/subscriptions`
- `GET /admin/plans`
- `GET /admin/usage`
- `GET /admin/demo-accounts`
- `POST /admin/demo-accounts/:businessId/reset`
- `POST /admin/demo-accounts/:businessId/seed`
- `POST /admin/demo-accounts/:businessId/validate`
- `GET /admin/system-health`

## Tests

```bash
npm test
```

The tests mock the database adapter and cover auth, role permissions, admin user management, pagination, audit logging, journal balancing, trial balance imbalance detection, report debugger output, admin notes, usage/subscription lists, accounting ops review workflows, business memory, industry playbook suggestions, internal Ask Kyakya persistence, system health, and data quality shape.

Real DB smoke/accounting verification is opt-in:

```bash
npm run smoke
```

The integration tests use:

```text
DATABASE_URL=
INTEGRATION_BUSINESS_ID=1
INTEGRATION_REPORT_YEAR=2025
ADMIN_TEST_EMAIL=
ADMIN_TEST_PASSWORD=
```

`ADMIN_TEST_EMAIL` and `ADMIN_TEST_PASSWORD` are required for the admin login smoke case to run. If omitted, the schema/accounting smoke tests still run and the admin login case is skipped.

Local full smoke flow:

```bash
npm run migrate

NODE_ENV=development \
DEV_ADMIN_EMAIL=admin-dev@kyakya.local \
DEV_ADMIN_PASSWORD='replace-with-a-strong-local-password' \
DEV_ADMIN_NAME='Local Dev Admin' \
DEV_ADMIN_ROLE=super_admin \
npm run admin:create-dev

ADMIN_TEST_EMAIL=admin-dev@kyakya.local \
ADMIN_TEST_PASSWORD='replace-with-a-strong-local-password' \
npm run smoke
```

```bash
npm run check
```

Runs syntax checks for the server, app, accounting, and report modules.
