# Lovable Backend Readiness

This backend is aligned for `kyakya-admin-hub` to switch from mocks to live API with:

```text
VITE_USE_MOCKS=false
VITE_ADMIN_API_BASE_URL=http://localhost:4000/admin
```

## Aligned

- Unified `/admin` API only.
- Admin users are stored in `admin_users`, separate from customer users.
- Customer JWTs are rejected on `/admin`.
- Server-side permissions protect routes; frontend permissions are UX only.
- `GET /admin/me` returns Lovable admin identity with permissions.
- Primary dashboard/business/accounting ops endpoints include `data`/`meta`.
- List endpoints include `data` and `pagination` while preserving legacy `items`.
- Errors are structured as `{ error: { code, message, details }, meta }`.
- Money fields for Lovable rollups are exposed in cents.
- `kyakya_pro` and `kyakya_pro_plus` remain unlimited with null limits.
- Accounting Ops queries filter `routing_target = back_office`.
- Summary series endpoint is pre-aggregated.
- Request IDs continue through `x-request-id` and response `meta`.

## Route Aliases Added

- `GET /admin/me`
- `GET /admin/summary/series`
- `GET /admin/businesses/:businessId/overview`
- `GET /admin/businesses/:businessId/journals`
- `GET /admin/businesses/:businessId/chart-of-accounts`
- `GET /admin/businesses/:businessId/reports`
- `GET /admin/businesses/:businessId/report-debugger`
- `GET /admin/businesses/:businessId/chat`
- `GET /admin/businesses/:businessId/audit`
- `GET /admin/users`
- `POST /admin/users/invite`
- `PATCH /admin/users/:userId/suspend`
- `POST /admin/users/:userId/resend-invite`
- `PATCH /admin/users/:userId/role`
- `GET /admin/uploads`
- `POST /admin/uploads/signed-url`

## Intentionally not_configured

- External AI provider
- SMS delivery
- Slack delivery
- Queue workers
- Upload parser worker
- Signed URL upload provider
- Stripe webhook ingestion

These return explicit `not_configured` status where applicable and never fake successful external work.

## Migration Required

Apply migrations before using the live DB:

```bash
npm run migrate
npm run check:schema
```

Migration `003_lovable_contract_alignment.sql` adds:

- `accounting_review_items.routing_target`
- `accounting_review_items.posting_decision`
- routing/status index

## Remaining Backend Gaps

- Full persistent idempotency store is not implemented; current idempotency is process-local.
- Structured logs are still minimal.
- Customer user invite/suspend/resend/role endpoints audit the action and return `deliveryStatus: not_configured`; actual email/invite delivery is not wired.
- Chart of accounts CRUD is not implemented; read endpoint exists.
- Upload signed URL endpoint is a placeholder.
- AI routing service is deterministic/stubbed and returns `aiProviderStatus: not_configured`.

## Validation

Run:

```bash
npm run check
npm test
```

Current expected status:

- Syntax checks pass.
- Unit tests pass.
- Schema check passes after migrations are applied.
