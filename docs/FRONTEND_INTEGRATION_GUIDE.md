# Kyakya Admin Hub Frontend Integration Guide

This guide is for the `kyakya-admin-hub` frontend.

## Base URL

Development:

```text
http://localhost:4000/admin
```

Use an environment variable in the frontend:

```text
VITE_ADMIN_API_BASE_URL=http://localhost:4000/admin
```

## Auth Flow

1. POST admin credentials to `/admin/auth/login`.
2. Store the returned JWT from `response.data.token`.
3. Send the JWT on every protected request:

```http
Authorization: Bearer <admin-token>
Content-Type: application/json
```

4. Call `/admin/me` on app boot to validate the token and load the admin profile.
5. On `401`, clear local auth state and route to login.
6. On `/admin/auth/logout`, discard the token client-side.

Admin tokens are not customer app tokens. Customer JWTs are rejected by `/admin` because admin JWTs must include `kind: "admin"`.

## Token Storage

Recommended MVP approach:

- Store the token in memory first.
- If persistence is required, use localStorage with a dedicated key such as `kyakya.admin.token`.
- Never reuse customer app auth keys.
- Clear admin auth on `401` or logout.

Future production hardening can move admin auth to secure, same-site HTTP-only cookies if the deployment model supports it.

## Required Headers

For JSON requests:

```http
Authorization: Bearer <admin-token>
Content-Type: application/json
Accept: application/json
```

Optional request correlation:

```http
x-request-id: <uuid>
```

If the frontend does not provide `x-request-id`, the backend generates one and returns it in the response header.

## Request IDs

Every response includes:

```http
x-request-id: <uuid>
```

Frontend behavior:

- Capture it from failed requests.
- Display or copy it in internal error details.
- Include it in support/debug reports.
- Do not show it as primary UI text.

## Pagination

Paginated endpoints accept:

```text
page=1&limit=25
```

Current response shape:

```json
{
  "page": 1,
  "limit": 25,
  "total": 100,
  "items": []
}
```

Frontend-normalized shape, if desired:

```json
{
  "data": [],
  "pagination": {
    "page": 1,
    "limit": 25,
    "total": 100,
    "totalPages": 4
  }
}
```

Until the backend changes shape, the frontend should read `items` directly.

## Filtering

Filters are plain query params. Examples:

```text
/admin/businesses?search=marc&plan=kyakya_pro&page=1&limit=25
/admin/accounting-ops/reviews?confidenceBand=low&assignedToMe=true
/admin/data-quality?businessId=1&status=open&severity=high
```

Empty filter values should be omitted rather than sent as empty strings.

## Sorting

Endpoints that support sorting use:

```text
sortBy=name&sortDirection=asc
```

Unsupported sort keys fall back to the endpoint default. The frontend should still restrict sort menus to known values for each table.

## Errors

Current backend error shape:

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

Recommended frontend normalization:

```ts
type ApiError = {
  code: string;
  message: string;
  details?: Record<string, unknown>;
  requestId?: string;
};
```

Suggested mapping:

- `401` -> `UNAUTHORIZED`
- `403` -> `FORBIDDEN`
- `404` -> `NOT_FOUND`
- `400` -> `BAD_REQUEST`
- `500+` -> `SERVER_ERROR`
- `REASON_REQUIRED` -> show the reason field requirement.
- `UNBALANCED` -> show balanced debit/credit requirement.
- `FORBIDDEN_ROLE` -> show that this action needs higher accounting approval.

Use `error.message` as the user-facing message only in internal admin contexts. For polished UI, map common `error.code` values to friendlier text.

## Forbidden Actions

When an endpoint returns `403`:

- Do not retry automatically.
- Keep the user on the current page.
- Show a restrained permission message.
- Disable or hide future instances of the same action when the role is known not to have that permission.

Do not infer accounting authority from role labels alone. The backend permission check is the source of truth.

## Roles and Permissions

Core behavior:

- `super_admin`: all permissions.
- `read_only_admin`: view-only permissions.
- `accounting_lead`: can approve/post high-risk accounting reviews.
- `bookkeeper`: can work simple reviews, request clarifications, and suggest rules, but cannot post high-risk items without approval.
- `support_admin`: support and upload workflows.
- `billing_admin`: subscription, billing, and usage workflows.
- `engineering_admin`: system health, diagnostics, audit visibility.
- `qa_admin`: demo and QA workflows.

The API does not yet expose a dedicated permissions endpoint. Frontend MVP can map role defaults locally, but must still handle `403`.

## Mutations and Reasons

Most write actions require:

```json
{ "reason": "Why this admin action is being taken" }
```

Frontend behavior:

- Require a reason field in modals/forms for admin writes.
- Keep reasons concise but meaningful.
- Display reasons in audit/intervention history.
- Do not display reasons as normal success content.

Accounting Ops state changes must send `reason`. Internal Ask Kyakya is the exception: the backend accepts the current Admin Hub payload `{ question, contextReviewId }` and records an internal audit reason if one is not provided.

## Money Fields

Backend financial endpoints are canonical in integer cents. Keep legacy display shims for now, but prefer these fields when present:

- Transactions: `amountCents`, `currency`
- Ledger lines: `debitCents`, `creditCents`, `currency`
- Journal lines: `amountCents`, `debitCents`, `creditCents`, `currency`
- Trial balance: `debitBalanceCents`, `creditBalanceCents`, `netBalanceCents`, `totalDebitsCents`, `totalCreditsCents`, `normalBalanceOk`
- Reports: line `amountCents`, `accounts`, `formula`, `ledgerEntryIds`, `sourceTransactionIds`, `reconciled`
- Ratios: `value` as nullable number/string plus `numeratorCents` and `denominatorCents`

Do not run dollars-to-cents conversions on fields already ending in `Cents`.

## not_configured

Some integrations intentionally return `not_configured` because external AI, SMS, queue workers, or upload parser services are not wired yet.

Examples:

```json
{
  "data": {
    "status": "not_configured",
    "message": "Upload parser is not configured.",
    "docs": "docs/API_CONTRACT.md"
  },
  "meta": { "requestId": "...", "generatedAt": "..." }
}
```

```json
{
  "aiServiceStatus": "not_configured",
  "assistantMessage": {
    "message": "Internal Ask Kyakya is not configured yet. No accounting action was taken."
  }
}
```

Frontend behavior:

- Treat `not_configured` as a neutral setup status.
- Do not present it as a failed customer operation.
- Show empty/setup states for unavailable operational integrations.
- Never show fake AI/SMS/upload results.

## Empty States

Use empty states when:

- `items` is an empty array.
- `total` is `0`.
- A `not_configured` response returns no data.

Do not substitute mock rows or template accounting data. Admin Hub must reflect the real Kyakya database.

## Confidence Scores

Accounting Ops confidence is stored on a `0.0` to `10.0` scale.

Bands:

- `high`: `>= 8.5`
- `medium`: `>= 6.5` and `< 8.5`
- `low`: `< 6.5`

Frontend display:

- Show one decimal place when present, e.g. `7.8 / 10`.
- Use the backend `confidence_band` when present.
- If score is null, show `N/A`.
- Low confidence should make review priority visible, but should not imply the backend action failed.

## Audit Logs and Interventions

Audit logs are system records. Interventions are accounting/bookkeeping decision records.

Frontend behavior:

- Show audit logs in audit/history views.
- Show intervention reasons inside review detail timelines.
- Keep `before_value` and `after_value` behind expandable/debug sections.
- Do not let admins edit audit logs.
- Do not collapse high-risk approvals into generic "resolved" events; keep lead approval visible.

## Reports and Accounting Data

Reports, ratios, trial balance, ledger, and journal data are backend-calculated.

Frontend rules:

- Do not recalculate financial statements.
- Do not relabel accounting lines in a way that changes meaning.
- Treat returned totals and reconciliation flags as authoritative.
- For reports debugger, show formulas and included accounts/entries as diagnostic detail.

## Recommended Client Wrapper

```ts
async function adminApi<T>(path: string, options: RequestInit = {}): Promise<T> {
  const res = await fetch(`${ADMIN_API_BASE_URL}${path}`, {
    ...options,
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      Authorization: `Bearer ${getAdminToken()}`,
      ...(options.headers || {}),
    },
  });

  const requestId = res.headers.get("x-request-id") || undefined;
  const body = await res.json().catch(() => ({}));

  if (!res.ok) {
    throw {
      code: res.status === 403 ? "FORBIDDEN" : res.status === 401 ? "UNAUTHORIZED" : "API_ERROR",
      message: body.error || "Request failed",
      requestId,
      status: res.status,
    };
  }

  return body as T;
}
```

## MVP Frontend Route Map

Suggested first Admin Hub screens:

- Login: `POST /admin/auth/login`
- Shell/current admin: `GET /admin/auth/me`
- Dashboard: `GET /admin/summary`
- Businesses: `GET /admin/businesses`
- Business detail: `GET /admin/businesses/:businessId`
- Accounting Ops dashboard: `GET /admin/accounting-ops/summary`
- Review queue: `GET /admin/accounting-ops/reviews`
- Review detail: `GET /admin/accounting-ops/reviews/:reviewId`
- Confidence monitor: `GET /admin/accounting-ops/confidence-monitor`
- Internal Ask Kyakya: `POST /admin/internal-ask-kyakya`
- System health: `GET /admin/system-health`

## Known Contract Gaps

The current backend now returns Lovable-compatible wrappers on the primary MVP endpoints:

- `/admin/me`
- `/admin/summary`
- `/admin/summary/series`
- `/admin/businesses`
- `/admin/businesses/:businessId/overview`
- `/admin/accounting-ops/*` list/detail/summary routes
- `/admin/system-health`

For backward compatibility, several endpoints still include legacy top-level fields such as `items`, `page`, `limit`, and `total` alongside `data` and `pagination`.

Recommended future backend normalization:

- Single object: `{ data, meta }`
- List: `{ data, pagination, meta }`
- Error: `{ error: { code, message, details }, meta }`

Do not block frontend MVP on that change. Build a thin API client adapter so a future backend normalization only changes one frontend layer.
