const express = require("express");
const cors = require("cors");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const { randomUUID } = require("node:crypto");
const { config } = require("./config");
const defaultDb = require("./db");
const { requireAdminAuth, requirePermission } = require("./middleware/adminAuth");
const { writeAdminAudit } = require("./middleware/auditAdminAction");
const { pageParams, sendError, requireReason, httpError, idParam, optionalNumber, enumValue, sortClause } = require("./utils/http");
const accounting = require("./services/accounting");
const reports = require("./services/reports");
const accountingOps = require("./services/accountingOps");
const { hasPermission, ROLES } = require("./services/permissions");
const { toCents, convertAmountToUsdCents } = require("./utils/money");

const PLAN_LIMITS = {
  free: { max_transactions: 75, max_volume: 5000 },
  kyakya_plus: { max_transactions: 1000, max_volume: 100000 },
  kyakya_pro: { max_transactions: null, max_volume: null },
  kyakya_pro_plus: { max_transactions: null, max_volume: null },
};
const PLAN_KEYS = Object.keys(PLAN_LIMITS);
const SUBSCRIPTION_STATUSES = ["active", "inactive", "trialing", "past_due", "canceled", "suspended"];
const ACCOUNT_SEGMENTS = ["customer", "pilot", "demo"];
const DEMO_SEGMENT_ADMIN_ROLES = ["super_admin", "founder_admin", "engineering_admin"];
const BILLING_CYCLES = ["monthly", "annual", "yearly"];
const REVIEW_STATUSES = ["needs_review", "reviewed"];
const LEDGER_STATUSES = ["posted", "missing_ledger"];
const DEBIT_CREDIT = ["debit", "credit"];
const IDEMPOTENCY_CACHE = new Map();
const INTERNAL_ASK_RATE_LIMIT = new Map();

function requireAnyPermission(...permissions) {
  return (req, res, next) => {
    if (!req.admin) {
      return res.status(401).json({
        error: { code: "UNAUTHORIZED", message: "admin auth required", details: {} },
        meta: { requestId: req.requestId },
      });
    }
    if (!permissions.some((permission) => hasPermission(req.admin.role, permission))) {
      return res.status(403).json({
        error: { code: "FORBIDDEN", message: "admin permission not permitted", details: {} },
        meta: { requestId: req.requestId },
      });
    }
    return next();
  };
}

function parseCorsOrigins(value) {
  return String(value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function matchesWildcardOrigin(origin, pattern) {
  if (!pattern.includes("*")) return origin === pattern;
  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i").test(origin);
}

function isAllowedCorsOrigin(origin, allowedOrigins) {
  if (!origin) return true;
  return allowedOrigins.some((pattern) => matchesWildcardOrigin(origin, pattern));
}

function withQuery(url, query = {}) {
  for (const [key, value] of Object.entries(query || {})) {
    if (value == null || value === "") continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item != null && item !== "") url.searchParams.append(key, String(item));
      }
      continue;
    }
    url.searchParams.set(key, String(value));
  }
  return url;
}

function findArray(payload, keys = []) {
  for (const key of keys) {
    if (Array.isArray(payload?.[key])) {
      return payload[key];
    }
  }
  return [];
}

function normalizeProxyListResponse(req, payload, keys = []) {
  const items = findArray(payload, ["items", "data", ...keys]);
  return {
    ...(payload && typeof payload === "object" ? payload : {}),
    items,
    data: items,
    meta: meta(req),
  };
}

function normalizeProxyObjectResponse(req, payload, key) {
  const data = payload?.[key] || payload?.data || null;
  return {
    ...(payload && typeof payload === "object" ? payload : {}),
    [key]: data,
    data,
    meta: meta(req),
  };
}

function normalizeProxyMessagesResponse(req, payload) {
  const items = findArray(payload, ["messages", "items", "data"]);
  return {
    ...(payload && typeof payload === "object" ? payload : {}),
    thread: payload?.thread || null,
    messages: items,
    items,
    data: items,
    meta: meta(req),
  };
}

async function fetchKyakyaVisibility({
  requestId,
  fetchImpl,
  baseUrl,
  bearerToken,
  path,
  query,
  headers = {},
}) {
  if (!baseUrl) {
    const response = new Error("KYAKYA_MVP_API_BASE_URL is not configured");
    response.statusCode = 502;
    response.publicCode = "NOT_CONFIGURED";
    response.notConfigured = true;
    throw response;
  }

  if (!bearerToken) {
    const response = new Error("KYAKYA_MVP_ADMIN_BEARER_TOKEN is not configured");
    response.statusCode = 502;
    response.publicCode = "NOT_CONFIGURED";
    response.notConfigured = true;
    throw response;
  }

  const target = withQuery(new URL(path, baseUrl), query);
  const upstream = await fetchImpl(target, {
    method: "GET",
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${bearerToken}`,
      "x-request-id": requestId,
      ...headers,
    },
  });

  const raw = await upstream.text();
  let payload = null;
  try {
    payload = raw ? JSON.parse(raw) : null;
  } catch {
    payload = raw;
  }

  if (!upstream.ok) {
    const error = new Error(
      typeof payload?.message === "string"
        ? payload.message
        : typeof payload?.error?.message === "string"
          ? payload.error.message
          : `kyakya-mvp visibility request failed with ${upstream.status}`
    );
    error.statusCode = upstream.status === 404 ? 404 : 502;
    error.publicCode = upstream.status === 404 ? "NOT_FOUND" : "UPSTREAM_ERROR";
    throw error;
  }

  return payload && typeof payload === "object" ? payload : {};
}

function createApp({
  db = defaultDb,
  fetchImpl = global.fetch,
  kyakyaMvpApiBaseUrl = config.kyakyaMvpApiBaseUrl,
  kyakyaMvpAdminBearerToken = config.kyakyaMvpAdminBearerToken,
} = {}) {
  const app = express();
  app.locals.db = db;
  const allowedCorsOrigins = [
    ...parseCorsOrigins(config.corsOrigin),
    "https://*.lovable.app",
    "https://*.trycloudflare.com",
  ];
  app.use(cors({
    origin(origin, callback) {
      if (isAllowedCorsOrigin(origin, allowedCorsOrigins)) return callback(null, true);
      return callback(new Error("Not allowed by CORS"));
    },
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Authorization", "Content-Type", "x-request-id", "x-business-id"],
  }));
  app.use((req, res, next) => {
    req.requestId = req.headers["x-request-id"] || randomUUID();
    res.setHeader("x-request-id", req.requestId);
    next();
  });
  app.use(express.json({ limit: "2mb" }));

  app.get("/health", async (_req, res) => {
    res.json({ status: "ok", app: "kyakya-admin-api", environment: config.nodeEnv });
  });

  const kyakyaVisibilityProxy = {
    baseUrl: kyakyaMvpApiBaseUrl,
    bearerToken: kyakyaMvpAdminBearerToken,
    fetchImpl,
  };

  const admin = express.Router();

  admin.post("/auth/login", async (req, res) => {
    try {
      const email = String(req.body?.email || "").trim().toLowerCase();
      const password = String(req.body?.password || "");
      if (!email || !password) throw httpError(400, "email and password are required");
      const result = await db.query(
        `
        SELECT *
        FROM admin_users
        WHERE LOWER(email) = $1
          AND status = 'active'
        LIMIT 1;
        `,
        [email]
      );
      const adminUser = result.rows[0];
      if (!adminUser || !adminUser.password_hash || !(await bcrypt.compare(password, adminUser.password_hash))) {
        throw httpError(401, "invalid admin credentials");
      }
      await db.query("UPDATE admin_users SET last_login_at = NOW(), updated_at = NOW() WHERE id = $1", [adminUser.id]);
      const token = jwt.sign(
        { kind: "admin", adminId: adminUser.id, email: adminUser.email, role: adminUser.role, name: adminUser.name },
        config.adminJwtSecret,
        { expiresIn: "8h" }
      );
      res.json(objectResponse(req, { ...adminIdentity(adminUser), token }));
    } catch (error) {
      sendError(res, error, "admin login failed");
    }
  });

  admin.use(requireAdminAuth);

  admin.get("/auth/me", (req, res) => res.json({ admin: req.admin, data: adminIdentity(req.admin), meta: meta(req) }));
  admin.get("/me", (req, res) => res.json(objectResponse(req, adminIdentity(req.admin))));
  admin.post("/auth/logout", (_req, res) => res.json({ ok: true }));
  admin.get("/admin-users", requirePermission("admin_users:view"), adminUsersListHandler(db));
  admin.post("/admin-users", requirePermission("admin_users:manage"), adminUsersCreateHandler(db));
  admin.patch("/admin-users/:adminId", requirePermission("admin_users:manage"), adminUsersUpdateHandler(db));

  admin.get("/summary", requirePermission("dashboard:view"), async (req, res) => {
    try {
      const [businesses, subscriptions, transactions, reviews, audit, recentBusinesses, recentReviews, failedUploads, dataIssues] = await Promise.all([
	        db.query(`
	          SELECT
	            COUNT(*) FILTER (WHERE NOT ${metricsExcludedSql("businesses")})::int AS total,
	            COUNT(*)::int AS total_including_demo,
	            COUNT(*) FILTER (WHERE ${accountSegmentSql("businesses")} = 'customer')::int AS customer,
	            COUNT(*) FILTER (WHERE ${accountSegmentSql("businesses")} = 'pilot')::int AS pilot,
	            COUNT(*) FILTER (WHERE ${accountSegmentSql("businesses")} = 'demo')::int AS demo,
	            COUNT(*) FILTER (WHERE ${accountSegmentSql("businesses")} = 'demo' AND ${metricsExcludedSql("businesses")})::int AS excluded_demo,
	            COUNT(*) FILTER (WHERE NOT ${metricsExcludedSql("businesses")} AND created_at >= DATE_TRUNC('month', NOW()))::int AS new_this_month,
	            COUNT(*) FILTER (WHERE NOT ${metricsExcludedSql("businesses")} AND COALESCE(stage, '') = 'suspended')::int AS suspended,
	            COUNT(*) FILTER (WHERE NOT ${metricsExcludedSql("businesses")} AND COALESCE(stage, '') = 'churned')::int AS churned
	          FROM businesses;
	        `),
	        db.query(`
	          SELECT
	            COUNT(*) FILTER (WHERE NOT ${metricsExcludedSql("businesses")} AND subscriptions.plan <> 'free' AND subscriptions.status = 'active')::int AS paid,
	            COUNT(*) FILTER (WHERE NOT ${metricsExcludedSql("businesses")} AND subscriptions.plan = 'free')::int AS free,
	            COALESCE(SUM(CASE
	              WHEN NOT ${metricsExcludedSql("businesses")} AND subscriptions.status = 'active' THEN
	                CASE subscriptions.plan
	                  WHEN 'kyakya_plus' THEN 7900
	                  WHEN 'kyakya_pro' THEN 19900
	                  WHEN 'kyakya_pro_plus' THEN 39900
	                  ELSE 0
	                END
	              ELSE 0
	            END), 0)::bigint AS mrr_cents
	          FROM subscriptions
	          JOIN businesses ON businesses.id = subscriptions.business_id;
	        `),
	        db.query(`
	          SELECT COUNT(*)::int AS count, COALESCE(SUM(ABS(transactions.amount)), 0)::numeric AS volume
	          FROM transactions
	          JOIN businesses ON businesses.id = transactions.business_id
	          WHERE transactions.deleted_at IS NULL
	            AND NOT ${metricsExcludedSql("businesses")};
	        `),
	        db.query(`
	          SELECT COUNT(*)::int AS count
	          FROM transactions
	          JOIN businesses ON businesses.id = transactions.business_id
	          WHERE transactions.deleted_at IS NULL
	            AND transactions.needs_followup = true
	            AND NOT ${metricsExcludedSql("businesses")};
	        `),
        db.query("SELECT * FROM admin_audit_logs ORDER BY created_at DESC LIMIT 10;").catch(() => ({ rows: [] })),
	        db.query(`SELECT * FROM businesses WHERE NOT ${metricsExcludedSql("businesses")} ORDER BY created_at DESC LIMIT 10;`).catch(() => ({ rows: [] })),
	        db.query(`
	          SELECT transactions.*
	          FROM transactions
	          JOIN businesses ON businesses.id = transactions.business_id
	          WHERE transactions.deleted_at IS NULL
	            AND transactions.needs_followup = true
	            AND NOT ${metricsExcludedSql("businesses")}
	          ORDER BY transactions.created_at DESC
	          LIMIT 10;
	        `).catch(() => ({ rows: [] })),
        db.query("SELECT COUNT(*)::int AS count FROM uploads WHERE status IN ('failed', 'error')").catch((error) => isMissingTable(error) ? { rows: [{ count: 0 }] } : Promise.reject(error)),
        db.query("SELECT COUNT(*)::int AS count FROM data_quality_issues WHERE status = 'open'").catch(() => ({ rows: [{ count: 0 }] })),
      ]);
      const summary = {
        totalBusinesses: Number(businesses.rows[0]?.total || 0),
        activeBusinesses: Number(businesses.rows[0]?.total || 0) - Number(businesses.rows[0]?.suspended || 0) - Number(businesses.rows[0]?.churned || 0),
        newBusinessesThisMonth: Number(businesses.rows[0]?.new_this_month || 0),
        paidBusinesses: Number(subscriptions.rows[0]?.paid || 0),
        freeBusinesses: Number(subscriptions.rows[0]?.free || 0),
	        pilotBusinesses: Number(businesses.rows[0]?.pilot || 0),
	        customerBusinesses: Number(businesses.rows[0]?.customer || 0),
	        demoBusinesses: Number(businesses.rows[0]?.demo || 0),
	        excludedDemoBusinesses: Number(businesses.rows[0]?.excluded_demo || 0),
	        totalBusinessesIncludingDemo: Number(businesses.rows[0]?.total_including_demo || 0),
	        metricsExcludeDemo: true,
	        churnedBusinesses: Number(businesses.rows[0]?.churned || 0),
	        suspendedBusinesses: Number(businesses.rows[0]?.suspended || 0),
	        mrr: Number(subscriptions.rows[0]?.mrr_cents || 0),
	        mrrCents: Number(subscriptions.rows[0]?.mrr_cents || 0),
        currency: "USD",
        bookkeptValueUsdCents: toCents(transactions.rows[0]?.volume || 0),
        transactionsRecordedCount: Number(transactions.rows[0]?.count || 0),
        totalTransactionVolume: Number(transactions.rows[0]?.volume || 0),
        totalTransactionVolumeCents: toCents(transactions.rows[0]?.volume || 0),
        totalTransactionsProcessed: Number(transactions.rows[0]?.count || 0),
        openReviewItems: Number(reviews.rows[0]?.count || 0),
        openReviews: Number(reviews.rows[0]?.count || 0),
        failedUploads: Number(failedUploads.rows[0]?.count || 0),
        dataIssues: Number(dataIssues.rows[0]?.count || 0),
        businessesWithDataQualityIssues: 0,
        businessesOverPlanLimits: 0,
        accountingAlerts: [],
        recentBusinesses: recentBusinesses.rows,
        recentReviewItems: recentReviews.rows,
        recentAdminActions: audit.rows,
        systemStatus: "healthy",
        systemHealth: { api: "ok", database: "ok" },
      };
      res.json(objectResponse(req, summary));
    } catch (error) {
      sendError(res, error, "failed to read admin summary");
    }
  });

  admin.get("/summary/series", requirePermission("dashboard:view"), summarySeriesHandler(db));

  admin.get("/businesses", requirePermission("businesses:view"), async (req, res) => {
    try {
      const { page, limit, offset } = pageParams(req.query);
      const filters = [];
      const params = [];
      if (req.query.search) {
        params.push(`%${String(req.query.search).toLowerCase()}%`);
        filters.push(`(LOWER(businesses.name) LIKE $${params.length} OR LOWER(users.email) LIKE $${params.length})`);
      }
      if (req.query.plan) {
        params.push(enumValue(req.query.plan, PLAN_KEYS, "plan"));
        filters.push(`subscriptions.plan = $${params.length}`);
      }
      if (req.query.subscriptionStatus) {
        params.push(enumValue(req.query.subscriptionStatus, SUBSCRIPTION_STATUSES, "subscriptionStatus"));
        filters.push(`subscriptions.status = $${params.length}`);
      }
	      if (req.query.status) {
	        params.push(String(req.query.status));
	        filters.push(`businesses.stage = $${params.length}`);
	      }
	      if (req.query.segment) {
	        params.push(enumValue(req.query.segment, ACCOUNT_SEGMENTS, "segment"));
	        filters.push(`${accountSegmentSql("businesses")} = $${params.length}`);
	      }
	      if (req.query.includeDemo === "false") {
	        filters.push(`${accountSegmentSql("businesses")} <> 'demo'`);
	      }
	      if (req.query.includeExcluded === "false") {
	        filters.push(`NOT ${metricsExcludedSql("businesses")}`);
	      }
	      const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
      const orderBy = sortClause(req.query, {
        created_at: "businesses.created_at",
        name: "businesses.name",
        plan: "subscriptions.plan",
        status: "subscriptions.status",
      });
      const result = await db.query(
        `
        SELECT
	          businesses.*,
	          ${accountSegmentSql("businesses")} AS derived_account_segment,
	          ${metricsExcludedSql("businesses")} AS derived_excluded_from_metrics,
	          users.email AS owner_email,
          subscriptions.plan,
          subscriptions.status AS subscription_status,
          COUNT(*) OVER()::int AS total_count
        FROM businesses
        LEFT JOIN users ON users.id = businesses.user_id
        LEFT JOIN subscriptions ON subscriptions.business_id = businesses.id
        ${where}
        ORDER BY ${orderBy}
        LIMIT $${params.length + 1}
        OFFSET $${params.length + 2};
        `,
        [...params, limit, offset]
      );
      const items = result.rows.map(stripCount).map(normalizeBusinessRow);
      res.json(listResponse(req, { page, limit, total: Number(result.rows[0]?.total_count || 0), items }));
    } catch (error) {
      sendError(res, error, "failed to read businesses");
    }
  });

  admin.get("/businesses/:businessId", requirePermission("businesses:view"), async (req, res) => {
    try {
      const businessId = idParam(req.params.businessId, "businessId");
      const [profile, users, subscription, usage, snapshot, reviews, transactions, activity, chat] = await Promise.all([
        db.query("SELECT * FROM businesses WHERE id = $1", [businessId]),
        db.query("SELECT users.* FROM users JOIN user_businesses ON user_businesses.user_id = users.id WHERE user_businesses.business_id = $1", [businessId]).catch(() => ({ rows: [] })),
        getSubscription(db, businessId),
        getUsage(db, businessId),
        reports.profitLoss(db, businessId, { period: "year_to_date" }),
        db.query("SELECT * FROM transactions WHERE business_id = $1 AND needs_followup = true ORDER BY created_at DESC LIMIT 10", [businessId]),
        db.query("SELECT COUNT(*)::int AS count, COALESCE(SUM(amount), 0)::numeric AS volume FROM transactions WHERE business_id = $1 AND deleted_at IS NULL", [businessId]),
        db.query("SELECT * FROM transactions WHERE business_id = $1 ORDER BY created_at DESC LIMIT 10", [businessId]),
        db.query("SELECT * FROM chat_messages WHERE business_id = $1 ORDER BY created_at DESC LIMIT 10", [businessId]).catch(() => ({ rows: [] })),
      ]);
      const business = normalizeBusinessRow({
        ...(profile.rows[0] || { id: businessId }),
        owner_email: users.rows[0]?.email || null,
        owner_name: users.rows[0]?.name || users.rows[0]?.full_name || users.rows[0]?.display_name || null,
        plan: subscription.plan,
        subscription_status: subscription.status,
        transaction_count: transactions.rows[0]?.count || 0,
        open_reviews: reviews.rows.length,
        last_active_at: activity.rows[0]?.created_at || profile.rows[0]?.updated_at || profile.rows[0]?.created_at || null,
      });
      const detail = {
        ...business,
	        business: profile.rows[0] ? normalizeBusinessRow(profile.rows[0]) : null,
        businessId: profile.rows[0]?.id || businessId,
        currency: profile.rows[0]?.currency || "USD",
        ownerUser: users.rows[0] || null,
        owner: users.rows[0] || null,
        users: users.rows,
        subscription,
        usage,
        financialSnapshot: snapshot,
        transactionSummary: transactions.rows[0] || { count: 0, volume: 0 },
        ledgerStatus: await accounting.getTrialBalance(db, businessId).catch((error) => ({ error: error.message })),
        openReviews: reviews.rows,
        dataQualityScore: (await accounting.runDataQualityChecks(db, businessId)).score,
        recentActivity: activity.rows,
        recentAIClassifications: chat.rows,
        recentUploads: [],
      };
      res.json(objectResponse(req, detail));
    } catch (error) {
      sendError(res, error, "failed to read business");
    }
  });

	  admin.patch("/businesses/:businessId", requirePermission("businesses:manage"), async (req, res) => {
    try {
      requireReason(req);
      const businessId = idParam(req.params.businessId, "businessId");
      const updated = await db.transaction(async (client) => {
        const before = await client.query("SELECT * FROM businesses WHERE id = $1", [businessId]);
        if (!before.rows[0]) throw httpError(404, "business not found");
        const fields = businessProfilePatchFields(req.body || {});
        if (!fields.length) throw httpError(400, "at least one supported business profile field is required");
        const assignments = fields.map((field, index) => `${field.column} = $${index + 2}`);
        const result = await client.query(
          `
          UPDATE businesses
          SET ${assignments.join(", ")}
          WHERE id = $1
          RETURNING *;
          `,
          [businessId, ...fields.map((field) => field.value)]
        );
        await writeAdminAudit(client, req, "business.profile.update", "business", businessId, {
          beforeValue: before.rows[0],
          afterValue: result.rows[0],
          businessId,
        });
        return result.rows[0];
      });
      res.json(objectResponse(req, normalizeBusinessRow(updated)));
    } catch (error) {
      sendError(res, error, "failed to update business profile");
    }
	  });

	  admin.patch("/businesses/:businessId/account-segment", requirePermission("businesses:manage"), async (req, res) => {
	    try {
	      const reason = requireReason(req);
	      if (!DEMO_SEGMENT_ADMIN_ROLES.includes(req.admin.role)) {
	        throw httpError(403, "You do not have permission to change demo account segmentation.", "FORBIDDEN_ROLE");
	      }
	      const businessId = idParam(req.params.businessId, "businessId");
	      const accountSegment = enumValue(req.body.accountSegment || req.body.account_segment, ACCOUNT_SEGMENTS, "accountSegment");
	      const excludedFromMetrics = typeof req.body.excludedFromMetrics === "boolean"
	        ? req.body.excludedFromMetrics
	        : typeof req.body.excluded_from_metrics === "boolean"
	          ? req.body.excluded_from_metrics
	          : accountSegment === "demo";
	      const demoScenarioKey = req.body.demoScenarioKey ?? req.body.demo_scenario_key ?? null;
	      const updated = await db.transaction(async (client) => {
	        const before = await client.query("SELECT * FROM businesses WHERE id = $1", [businessId]);
	        if (!before.rows[0]) throw httpError(404, "business not found");
	        const result = await client.query(
	          `
	          UPDATE businesses
	          SET account_segment = $2,
	              excluded_from_metrics = $3,
	              demo_scenario_key = CASE WHEN $2 = 'demo' THEN COALESCE($4, demo_scenario_key) ELSE NULL END,
	              updated_at = NOW()
	          WHERE id = $1
	          RETURNING *;
	          `,
	          [businessId, accountSegment, excludedFromMetrics, demoScenarioKey]
	        );
	        await writeAdminAudit(client, req, "business.account_segment.update", "business", businessId, {
	          beforeValue: before.rows[0],
	          afterValue: result.rows[0],
	          businessId,
	          reason,
	        });
	        return result.rows[0];
	      });
	      res.json(objectResponse(req, normalizeBusinessRow(updated)));
	    } catch (error) {
	      sendError(res, error, "failed to update business account segment");
	    }
	  });

	  admin.get("/businesses/:businessId/overview", requirePermission("businesses:view"), businessOverviewHandler(db));

  admin.get("/businesses/:businessId/users", requirePermission("users:view"), async (req, res) => {
    try {
      const result = await db.query("SELECT users.* FROM users JOIN user_businesses ON user_businesses.user_id = users.id WHERE user_businesses.business_id = $1", [idParam(req.params.businessId, "businessId")]);
      res.json({ items: result.rows });
    } catch (error) {
      sendError(res, error, "failed to read business users");
    }
  });

  admin.get("/users", requirePermission("users:view"), usersListHandler(db));
  admin.post("/users/invite", requirePermission("users:manage"), userInviteHandler(db));
  admin.patch("/users/:userId/suspend", requirePermission("users:manage"), userSuspendHandler(db));
  admin.post("/users/:userId/resend-invite", requirePermission("users:manage"), userResendInviteHandler(db));
  admin.patch("/users/:userId/role", requirePermission("users:manage"), userRoleHandler(db));

  admin.get("/businesses/:businessId/notes", requirePermission("support:view"), async (req, res) => {
    try {
      const { page, limit, offset } = pageParams(req.query);
      const result = await db.query(
        `
        SELECT admin_notes.*, admin_users.email AS admin_email, COUNT(*) OVER()::int AS total_count
        FROM admin_notes
        LEFT JOIN admin_users ON admin_users.id = admin_notes.admin_id
        WHERE admin_notes.business_id = $1
        ORDER BY admin_notes.created_at DESC
        LIMIT $2
        OFFSET $3;
        `,
        [idParam(req.params.businessId, "businessId"), limit, offset]
      );
      res.json({ page, limit, total: Number(result.rows[0]?.total_count || 0), items: result.rows.map(stripCount) });
    } catch (error) {
      sendError(res, error, "failed to read admin notes");
    }
  });

  admin.post("/businesses/:businessId/notes", requirePermission("support:manage"), async (req, res) => {
    try {
      const businessId = idParam(req.params.businessId, "businessId");
      const note = String(req.body?.note || "").trim();
      if (!note) throw httpError(400, "note is required");
      const created = await db.transaction(async (client) => {
        const result = await client.query(
          `
          INSERT INTO admin_notes (business_id, admin_id, note, visibility)
          VALUES ($1, $2, $3, 'internal')
          RETURNING *;
          `,
          [businessId, req.admin.id, note]
        );
        await writeAdminAudit(client, req, "admin_note.create", "admin_note", result.rows[0].id, { afterValue: result.rows[0], businessId });
        return result.rows[0];
      });
      res.status(201).json(created);
    } catch (error) {
      sendError(res, error, "failed to create admin note");
    }
  });

  admin.get("/businesses/:businessId/subscription", requirePermission("subscriptions:view"), async (req, res) => {
    try {
      res.json(await getSubscription(db, idParam(req.params.businessId, "businessId")));
    } catch (error) {
      sendError(res, error, "failed to read subscription");
    }
  });

  admin.patch("/businesses/:businessId/subscription", requirePermission("subscriptions:manage"), async (req, res) => {
    try {
      requireReason(req);
      const businessId = idParam(req.params.businessId, "businessId");
      const updated = await db.transaction(async (client) => {
        const before = await getSubscription(client, businessId);
        const plan = enumValue(req.body.plan, PLAN_KEYS, "plan", before?.plan || "free");
        const status = enumValue(req.body.status, SUBSCRIPTION_STATUSES, "status", before?.status || "active");
        const cycle = enumValue(req.body.billing_cycle || req.body.billingCycle, BILLING_CYCLES, "billingCycle", before?.billing_cycle || "monthly");
        const result = await client.query(
          `
          INSERT INTO subscriptions (business_id, plan, status, billing_cycle, updated_at)
          VALUES ($1, $2, $3, $4, NOW())
          ON CONFLICT (business_id)
          DO UPDATE SET plan = EXCLUDED.plan, status = EXCLUDED.status, billing_cycle = EXCLUDED.billing_cycle, updated_at = NOW()
          RETURNING *;
          `,
          [businessId, plan, status, cycle]
        );
        await writeAdminAudit(client, req, "subscription.update", "subscription", businessId, { beforeValue: before, afterValue: result.rows[0], businessId });
        return result.rows[0];
      });
      res.json(updated);
    } catch (error) {
      sendError(res, error, "failed to update subscription");
    }
  });

  admin.get("/businesses/:businessId/usage", requirePermission("usage:view"), async (req, res) => {
    try {
      res.json(await getUsage(db, idParam(req.params.businessId, "businessId")));
    } catch (error) {
      sendError(res, error, "failed to read usage");
    }
  });

  admin.get("/businesses/:businessId/transactions", requirePermission("ledger:view"), async (req, res) => {
    try {
      const { page, limit, offset } = pageParams(req.query);
      const filters = ["business_id = $1", "deleted_at IS NULL"];
      const params = [idParam(req.params.businessId, "businessId")];
      if (req.query.search) {
        params.push(`%${String(req.query.search).toLowerCase()}%`);
        filters.push(`(LOWER(description) LIKE $${params.length} OR LOWER(party) LIKE $${params.length} OR LOWER(raw_message) LIKE $${params.length})`);
      }
      if (req.query.category) {
        params.push(req.query.category);
        filters.push(`category = $${params.length}`);
      }
      if (req.query.sourceType) {
        params.push(req.query.sourceType);
        filters.push(`source = $${params.length}`);
      }
      if (req.query.reviewStatus) {
        const reviewStatus = enumValue(req.query.reviewStatus, REVIEW_STATUSES, "reviewStatus");
        if (reviewStatus === "needs_review") filters.push("needs_followup = true");
        if (reviewStatus === "reviewed") filters.push("needs_followup = false");
      }
      const minAmount = optionalNumber(req.query.minAmount, "minAmount");
      if (minAmount != null) {
        params.push(minAmount);
        filters.push(`amount >= $${params.length}`);
      }
      const maxAmount = optionalNumber(req.query.maxAmount, "maxAmount");
      if (maxAmount != null) {
        params.push(maxAmount);
        filters.push(`amount <= $${params.length}`);
      }
      const ledgerStatus = enumValue(req.query.ledgerStatus, LEDGER_STATUSES, "ledgerStatus", "");
      if (req.query.dateFrom) {
        params.push(req.query.dateFrom);
        filters.push(`created_at >= $${params.length}::date`);
      }
      if (req.query.dateTo) {
        params.push(req.query.dateTo);
        filters.push(`created_at < $${params.length}::date + INTERVAL '1 day'`);
      }
      const result = await db.query(
        `
        SELECT
          transactions.*,
          CASE WHEN EXISTS (
	            SELECT 1 FROM ledger_entries
	            WHERE ledger_entries.transaction_id = transactions.id
	              AND ledger_entries.business_id = transactions.business_id
          ) THEN 'posted' ELSE 'missing_ledger' END AS ledger_status,
          COUNT(*) OVER()::int AS total_count
        FROM transactions
        WHERE ${filters.join(" AND ")}
          ${
            ledgerStatus === "posted"
	              ? "AND EXISTS (SELECT 1 FROM ledger_entries WHERE ledger_entries.transaction_id = transactions.id AND ledger_entries.business_id = transactions.business_id)"
	              : ledgerStatus === "missing_ledger"
	                ? "AND NOT EXISTS (SELECT 1 FROM ledger_entries WHERE ledger_entries.transaction_id = transactions.id AND ledger_entries.business_id = transactions.business_id)"
                : ""
          }
        ORDER BY created_at DESC
        LIMIT $${params.length + 1}
        OFFSET $${params.length + 2};
        `,
        [...params, limit, offset]
      );
      const items = result.rows.map(transactionSummary).map(stripCount);
      res.json(listResponse(req, { page, limit, total: Number(result.rows[0]?.total_count || 0), items }));
    } catch (error) {
      sendError(res, error, "failed to read transactions");
    }
  });

  admin.get("/businesses/:businessId/transactions/:transactionId", requirePermission("ledger:view"), async (req, res) => {
    try {
      const businessId = idParam(req.params.businessId, "businessId");
      const transactionId = idParam(req.params.transactionId, "transactionId");
      const [transaction, ledger, audit] = await Promise.all([
        db.query("SELECT * FROM transactions WHERE business_id = $1 AND id = $2", [businessId, transactionId]),
        db.query(`
          SELECT ledger_entries.*, chart_of_accounts.name AS account_name, chart_of_accounts.type AS account_type
          FROM ledger_entries
          JOIN chart_of_accounts ON chart_of_accounts.id = ledger_entries.account_id
          WHERE ledger_entries.business_id = $1 AND ledger_entries.transaction_id = $2
          ORDER BY ledger_entries.id;
        `, [businessId, transactionId]),
        db.query("SELECT * FROM audit_logs WHERE business_id = $1 AND transaction_id = $2 ORDER BY created_at DESC", [businessId, transactionId]).catch(() => ({ rows: [] })),
      ]);
      res.json({
        transaction: transaction.rows[0] ? transactionSummary(transaction.rows[0]) : null,
        originalInput: transaction.rows[0]?.raw_message || null,
        aiInterpretation: transaction.rows[0]?.metadata || null,
        finalCategory: transaction.rows[0]?.category || null,
        sourceDocument: null,
        ledgerEntries: ledger.rows.map(ledgerEntryPayload),
        financialStatementImpact: statementImpact(ledger.rows),
        auditHistory: audit.rows,
      });
    } catch (error) {
      sendError(res, error, "failed to read transaction");
    }
  });

  admin.patch("/transactions/:transactionId/review-status", requirePermission("accounting_reviews:resolve"), async (req, res) => {
    try {
      requireReason(req);
      const transactionId = idParam(req.params.transactionId, "transactionId");
      const status = enumValue(req.body.status || req.body.reviewStatus, REVIEW_STATUSES, "reviewStatus");
      const updated = await db.transaction(async (client) => {
        const before = await client.query("SELECT * FROM transactions WHERE id = $1 AND deleted_at IS NULL", [transactionId]);
        if (!before.rows[0]) throw httpError(404, "transaction not found");
        const needsFollowup = status === "needs_review";
        const result = await client.query(
          "UPDATE transactions SET needs_followup = $2 WHERE id = $1 RETURNING *",
          [transactionId, needsFollowup]
        );
        await writeAdminAudit(client, req, "transaction.review_status.update", "transaction", transactionId, {
          beforeValue: before.rows[0],
          afterValue: result.rows[0],
          businessId: result.rows[0].business_id,
        });
        return result.rows[0];
      });
      res.json(objectResponse(req, transactionSummary({ ...updated, ledger_status: updated.needs_followup ? "missing_ledger" : "posted" })));
    } catch (error) {
      sendError(res, error, "failed to update transaction review status");
    }
  });

  admin.get("/businesses/:businessId/ledger", requirePermission("ledger:view"), async (req, res) => {
    try {
      const { page, limit, offset } = pageParams(req.query);
      const filters = ["ledger_entries.business_id = $1"];
      const params = [idParam(req.params.businessId, "businessId")];
      if (req.query.accountId) {
        params.push(idParam(req.query.accountId, "accountId"));
        filters.push(`ledger_entries.account_id = $${params.length}`);
      }
      if (req.query.dateFrom) {
        params.push(req.query.dateFrom);
        filters.push(`ledger_entries.created_at >= $${params.length}::date`);
      }
      if (req.query.dateTo) {
        params.push(req.query.dateTo);
        filters.push(`ledger_entries.created_at < $${params.length}::date + INTERVAL '1 day'`);
      }
      if (req.query.sourceType) {
        params.push(req.query.sourceType);
        filters.push(`transactions.source = $${params.length}`);
      }
      const debitCredit = enumValue(req.query.debitCredit, DEBIT_CREDIT, "debitCredit", "");
      if (debitCredit === "debit") filters.push("ledger_entries.debit > 0");
      if (debitCredit === "credit") filters.push("ledger_entries.credit > 0");
      if (req.query.reportCategory) {
        params.push(req.query.reportCategory);
        filters.push(`chart_of_accounts.type = $${params.length}`);
      }
      const result = await db.query(
        `
        SELECT
          ledger_entries.id,
          ledger_entries.transaction_id,
          ledger_entries.created_at AS date,
          chart_of_accounts.id AS account_id,
          chart_of_accounts.name AS account,
          chart_of_accounts.type AS account_type,
          ledger_entries.debit,
          ledger_entries.credit,
          ledger_entries.description AS memo,
          transactions.source AS source_type,
          COUNT(*) OVER()::int AS total_count
        FROM ledger_entries
        JOIN chart_of_accounts ON chart_of_accounts.id = ledger_entries.account_id
        LEFT JOIN transactions ON transactions.id = ledger_entries.transaction_id
        WHERE ${filters.join(" AND ")}
        ORDER BY ledger_entries.created_at DESC, ledger_entries.id DESC
        LIMIT $${params.length + 1} OFFSET $${params.length + 2};
        `,
        [...params, limit, offset]
      );
      const items = result.rows.map(stripCount).map(ledgerEntryPayload);
      res.json(listResponse(req, { page, limit, total: Number(result.rows[0]?.total_count || 0), items }));
    } catch (error) {
      sendError(res, error, "failed to read ledger");
    }
  });

  admin.get("/businesses/:businessId/accounts", requirePermission("chart_of_accounts:view"), async (req, res) => {
    try {
      const result = await db.query("SELECT * FROM chart_of_accounts WHERE business_id = $1 ORDER BY type, name", [idParam(req.params.businessId, "businessId")]);
      res.json({ items: result.rows.map((row) => ({ ...row, normalBalance: ["asset", "expense", "cogs"].includes(row.type) ? "debit" : "credit", statementMapping: ["asset", "liability", "equity"].includes(row.type) ? "balance_sheet" : "profit_loss" })) });
    } catch (error) {
      sendError(res, error, "failed to read accounts");
    }
  });
  admin.get("/businesses/:businessId/chart-of-accounts", requirePermission("chart_of_accounts:view"), async (req, res) => {
    try {
      const result = await db.query("SELECT * FROM chart_of_accounts WHERE business_id = $1 ORDER BY type, name", [idParam(req.params.businessId, "businessId")]);
      res.json({ items: result.rows.map((row) => ({ ...row, normalBalance: ["asset", "expense", "cogs"].includes(row.type) ? "debit" : "credit", statementMapping: ["asset", "liability", "equity"].includes(row.type) ? "balance_sheet" : "profit_loss" })), data: result.rows, meta: meta(req) });
    } catch (error) {
      sendError(res, error, "failed to read chart of accounts");
    }
  });

  admin.get("/businesses/:businessId/journal-entries", requirePermission("journal_entries:view"), async (req, res) => {
    try {
      const result = await db.query(
        `
        SELECT transactions.*
        FROM transactions
        WHERE transactions.business_id = $1
          AND transactions.deleted_at IS NULL
          AND EXISTS (
            SELECT 1
            FROM ledger_entries
            WHERE ledger_entries.business_id = transactions.business_id
              AND ledger_entries.transaction_id = transactions.id
          )
        ORDER BY transactions.created_at DESC;
        `,
        [idParam(req.params.businessId, "businessId")]
      );
      const items = result.rows.map(journalPayload);
      res.json(listResponse(req, { page: 1, limit: items.length, total: items.length, items }));
    } catch (error) {
      sendError(res, error, "failed to read journal entries");
    }
  });
  admin.get("/businesses/:businessId/journals", requirePermission("journal_entries:view"), async (req, res) => {
    try {
      const result = await db.query(
        `
        SELECT transactions.*
        FROM transactions
        WHERE transactions.business_id = $1
          AND transactions.deleted_at IS NULL
          AND EXISTS (
            SELECT 1
            FROM ledger_entries
            WHERE ledger_entries.business_id = transactions.business_id
              AND ledger_entries.transaction_id = transactions.id
          )
        ORDER BY transactions.created_at DESC;
        `,
        [idParam(req.params.businessId, "businessId")]
      );
      const items = result.rows.map(journalPayload);
      res.json(listResponse(req, { page: 1, limit: items.length, total: items.length, items }));
    } catch (error) {
      sendError(res, error, "failed to read journals");
    }
  });

  admin.post("/businesses/:businessId/journal-entries", requirePermission("journal_entries:create"), async (req, res) => {
    try {
      requireReason(req);
      const cached = getIdempotentResponse(req, "journal.create");
      if (cached) return res.status(cached.status).json(cached.body);
      const businessId = idParam(req.params.businessId, "businessId");
      const result = await db.transaction(async (client) => {
        const created = await accounting.createJournalEntry(client, businessId, req.body, req.admin.id);
        await writeAdminAudit(client, req, "journal_entry.create", "journal_entry", created.journalEntry.id, { afterValue: created, businessId });
        return created;
      });
      storeIdempotentResponse(req, "journal.create", 201, result);
      res.status(201).json(result);
    } catch (error) {
      sendError(res, error, "failed to create journal entry");
    }
  });

  admin.get("/businesses/:businessId/journal-entries/:journalId", requirePermission("journal_entries:view"), async (req, res) => {
    try {
      const [journal, lines] = await Promise.all([
        db.query("SELECT * FROM transactions WHERE business_id = $1 AND id = $2", [idParam(req.params.businessId, "businessId"), idParam(req.params.journalId, "journalId")]),
        db.query("SELECT * FROM ledger_entries WHERE business_id = $1 AND transaction_id = $2 ORDER BY id", [idParam(req.params.businessId, "businessId"), idParam(req.params.journalId, "journalId")]),
      ]);
      res.json(objectResponse(req, { journalEntry: journal.rows[0] ? journalPayload(journal.rows[0]) : null, lines: lines.rows.map(ledgerEntryPayload) }));
    } catch (error) {
      sendError(res, error, "failed to read journal entry");
    }
  });

  admin.post("/businesses/:businessId/journal-entries/:journalId/reverse", requirePermission("journal_entries:reverse"), async (req, res) => {
    try {
      requireReason(req);
      const businessId = idParam(req.params.businessId, "businessId");
      const journalId = idParam(req.params.journalId, "journalId");
      const reversal = await db.transaction(async (client) => {
        const journal = await client.query(
          `
          SELECT *
          FROM admin_journal_entries
          WHERE business_id = $1
            AND transaction_id = $2
          LIMIT 1;
          `,
          [businessId, journalId]
        );
        if (!journal.rows[0]) {
          const error = new Error("only admin journal entries can be reversed");
          error.statusCode = 400;
          throw error;
        }
        if (journal.rows[0].status === "reversed") {
          const error = new Error("journal entry has already been reversed");
          error.statusCode = 409;
          throw error;
        }
        const lines = await client.query("SELECT account_id, debit, credit, description FROM ledger_entries WHERE business_id = $1 AND transaction_id = $2", [businessId, journalId]);
        const created = await accounting.createJournalEntry(client, businessId, {
          date: req.body.date,
          reason: req.body.reason,
          memo: `Reversal of journal ${req.params.journalId}`,
          sourceType: "admin_adjustment",
          lines: lines.rows.map((line) => ({ accountId: line.account_id, debit: Number(line.credit), credit: Number(line.debit), memo: `Reversal: ${line.description || ""}` })),
        }, req.admin.id);
        await client.query(
          `
          UPDATE admin_journal_entries
          SET status = 'reversed',
              reversed_by_transaction_id = $3,
              reversed_by_admin_id = $4,
              reversal_reason = $5,
              reversed_at = NOW()
          WHERE business_id = $1
            AND transaction_id = $2;
          `,
          [businessId, journalId, created.journalEntry.id, req.admin.id, req.body.reason]
        );
        await writeAdminAudit(client, req, "journal_entry.reverse", "journal_entry", req.params.journalId, { afterValue: created, businessId });
        return created;
      });
      res.status(201).json(reversal);
    } catch (error) {
      sendError(res, error, "failed to reverse journal entry");
    }
  });

  admin.get("/businesses/:businessId/trial-balance", requirePermission("trial_balance:view"), async (req, res) => {
    try {
      res.json(objectResponse(req, await accounting.getTrialBalance(db, idParam(req.params.businessId, "businessId"), req.query)));
    } catch (error) {
      sendError(res, error, "failed to read trial balance");
    }
  });

  admin.get("/businesses/:businessId/reports/profit-loss", requirePermission("reports:view"), reportHandler(db, reports.profitLoss));
  admin.get("/businesses/:businessId/reports/balance-sheet", requirePermission("reports:view"), reportHandler(db, reports.balanceSheet));
  admin.get("/businesses/:businessId/reports/cash-flow", requirePermission("reports:view"), reportHandler(db, reports.cashFlow));
  admin.get("/businesses/:businessId/reports/ratios", requirePermission("reports:view"), reportHandler(db, reports.ratios));
  admin.get("/businesses/:businessId/ratios", requirePermission("reports:view"), reportHandler(db, reports.ratios));
  admin.get("/businesses/:businessId/reports", requirePermission("reports:view"), businessReportsHandler(db));

  admin.get("/businesses/:businessId/reports/debugger", requirePermission("reports:debug"), async (req, res) => {
    try {
      const statement = String(req.query.statement || "profit_loss");
      const businessId = idParam(req.params.businessId, "businessId");
      const report = statement.includes("balance")
        ? await reports.balanceSheet(db, businessId, req.query)
        : statement.includes("cash")
          ? await reports.cashFlow(db, businessId, req.query)
          : await reports.profitLoss(db, businessId, req.query);
      const lineKey = req.query.lineKey || null;
      const lineItems = report.lines || [
        ...(report.assets || []),
        ...(report.liabilities || []),
        ...(report.equity || []),
        ...(report.ratios || []),
      ];
      const matchingLineItems = lineKey
        ? lineItems.filter((line) => String(line.key || line.account || line.label || "").toLowerCase().includes(String(lineKey).toLowerCase()))
        : lineItems;
      const drilldown = lineKey
        ? await reports.lineDrilldown(db, businessId, req.query)
        : { accountsIncluded: report.debug?.accountsIncluded || matchingLineItems, ledgerEntriesIncluded: [], transactionsIncluded: [] };
      res.json({
        statement: report.statement || statement,
        period: req.query,
        lineItem: lineKey,
        amount: matchingLineItems.length === 1 ? matchingLineItems[0].amount ?? matchingLineItems[0].value ?? null : null,
        formula: report.formula || null,
        accountsIncluded: drilldown.accountsIncluded,
        ledgerEntriesIncluded: drilldown.ledgerEntriesIncluded,
        transactionsIncluded: drilldown.transactionsIncluded,
        reconciliationStatus: report.isBalanced === false ? "out_of_balance" : "calculated_from_ledger",
        rawCalculationDetails: report,
      });
    } catch (error) {
      sendError(res, error, "failed to debug report");
    }
  });
  admin.get("/businesses/:businessId/report-debugger", requirePermission("reports:debug"), async (req, res) => {
    try {
      const businessId = idParam(req.params.businessId, "businessId");
      const statement = String(req.query.statement || "profit_loss");
      const report = statement.includes("balance")
        ? await reports.balanceSheet(db, businessId, req.query)
        : statement.includes("cash")
          ? await reports.cashFlow(db, businessId, req.query)
          : await reports.profitLoss(db, businessId, req.query);
      const payload = {
        statement: report.statement || statement,
        period: req.query,
        formula: report.formula || null,
        rawCalculationDetails: report,
      };
      res.json(objectResponse(req, payload));
    } catch (error) {
      sendError(res, error, "failed to debug report");
    }
  });

  admin.get("/accounting-ops/summary", requirePermission("accounting_reviews:view"), accountingOpsSummaryHandler(db));
  admin.get("/accounting-ops/reviews", requirePermission("accounting_reviews:view"), accountingOpsReviewsHandler(db));
  admin.get("/accounting-ops/reviews/:reviewId", requirePermission("accounting_reviews:view"), accountingOpsReviewDetailHandler(db));
  admin.patch("/accounting-ops/reviews/:reviewId/assign", requirePermission("accounting_reviews:assign"), accountingOpsAssignHandler(db));
  admin.patch("/accounting-ops/reviews/:reviewId/status", requirePermission("accounting_reviews:resolve"), accountingOpsStatusHandler(db));
  admin.post("/accounting-ops/reviews/:reviewId/resolve", requirePermission("accounting_reviews:resolve"), accountingOpsResolveHandler(db));
  admin.post("/accounting-ops/reviews/:reviewId/post", requirePermission("accounting_reviews:post"), accountingOpsPostHandler(db));
  admin.post("/accounting-ops/reviews/:reviewId/interventions", requirePermission("accounting_reviews:resolve"), accountingOpsInterventionHandler(db));
  admin.post("/accounting-ops/interventions", requirePermission("accounting_reviews:resolve"), accountingOpsInterventionHandler(db));
  admin.get("/accounting-ops/low-confidence", requirePermission("accounting_reviews:view"), accountingOpsReviewsHandler(db, { confidenceBand: "low" }));
  admin.get("/accounting-ops/clarifications", requirePermission("accounting_reviews:view"), accountingOpsReviewsHandler(db, { statuses: ["needs_customer_clarification", "clarification_sent", "waiting_on_customer", "customer_replied"] }));
  admin.get("/accounting-ops/ready-to-post", requirePermission("accounting_reviews:view"), accountingOpsReviewsHandler(db, { statuses: ["ready_to_post", "pending_lead_approval"] }));
  admin.get("/accounting-ops/interventions", requirePermission("accounting_reviews:view"), accountingOpsInterventionsHandler(db));
  admin.get("/accounting-ops/confidence-monitor", requirePermission("accounting_reviews:view"), accountingOpsConfidenceMonitorHandler(db));
  admin.post("/accounting-ops/reviews/:reviewId/clarification", requirePermission("accounting_reviews:resolve"), accountingOpsClarificationHandler(db));
  admin.get("/accounting-ops/business-memory", requirePermission("business_memory:view"), businessMemoryListHandler(db));
  admin.post("/accounting-ops/business-memory", requirePermission("business_memory:manage"), businessMemoryCreateHandler(db));
  admin.patch("/accounting-ops/business-memory/:ruleId", requirePermission("business_memory:manage"), businessMemoryUpdateHandler(db));
  admin.get("/accounting-ops/industry-playbooks", requirePermission("industry_playbooks:view"), industryPlaybookSuggestionsHandler(db));
  admin.post("/accounting-ops/industry-playbooks/suggestions", requirePermission("industry_playbooks:manage"), industryPlaybookSuggestionCreateHandler(db));
  admin.get("/accounting-ops/data-quality", requirePermission("data_quality:view"), accountingOpsDataQualityHandler(db));
  admin.post("/internal-ask-kyakya", requirePermission("ai_supervision:chat"), internalAskKyakyaHandler(db));
  admin.get(
    "/kyakya/chat/threads",
    requireAnyPermission("ai_reasoning:view", "ai_supervision:view"),
    async (req, res) => {
      try {
        const payload = await fetchKyakyaVisibility({
          ...kyakyaVisibilityProxy,
          requestId: req.requestId,
          path: "/admin/chat/threads",
          query: req.query,
        });
        res.json(normalizeProxyListResponse(req, payload, ["threads"]));
      } catch (error) {
        if (error.notConfigured) {
          return res.status(502).json(notConfiguredResponse(req, error.message));
        }
        sendError(res, error, "failed to read Kyakya chat threads");
      }
    }
  );
  admin.get(
    "/kyakya/chat/threads/:threadId",
    requireAnyPermission("ai_reasoning:view", "ai_supervision:view"),
    async (req, res) => {
      try {
        const payload = await fetchKyakyaVisibility({
          ...kyakyaVisibilityProxy,
          requestId: req.requestId,
          path: `/admin/chat/threads/${encodeURIComponent(req.params.threadId)}`,
        });
        res.json(normalizeProxyObjectResponse(req, payload, "thread"));
      } catch (error) {
        if (error.notConfigured) {
          return res.status(502).json(notConfiguredResponse(req, error.message));
        }
        sendError(res, error, "failed to read Kyakya chat thread");
      }
    }
  );
  admin.get(
    "/kyakya/chat/threads/:threadId/messages",
    requireAnyPermission("ai_reasoning:view", "ai_supervision:view"),
    async (req, res) => {
      try {
        const payload = await fetchKyakyaVisibility({
          ...kyakyaVisibilityProxy,
          requestId: req.requestId,
          path: `/admin/chat/threads/${encodeURIComponent(req.params.threadId)}/messages`,
        });
        res.json(normalizeProxyMessagesResponse(req, payload));
      } catch (error) {
        if (error.notConfigured) {
          return res.status(502).json(notConfiguredResponse(req, error.message));
        }
        sendError(res, error, "failed to read Kyakya chat thread messages");
      }
    }
  );
  admin.get(
    "/kyakya/chat/decisions",
    requireAnyPermission("ai_reasoning:view", "ai_supervision:view"),
    async (req, res) => {
      try {
        const payload = await fetchKyakyaVisibility({
          ...kyakyaVisibilityProxy,
          requestId: req.requestId,
          path: "/admin/chat/decisions",
          query: req.query,
        });
        res.json(normalizeProxyListResponse(req, payload, ["decisions"]));
      } catch (error) {
        if (error.notConfigured) {
          return res.status(502).json(notConfiguredResponse(req, error.message));
        }
        sendError(res, error, "failed to read Kyakya chat decisions");
      }
    }
  );
  admin.get(
    "/kyakya/chat/decisions/:decisionId",
    requireAnyPermission("ai_reasoning:view", "ai_supervision:view"),
    async (req, res) => {
      try {
        const payload = await fetchKyakyaVisibility({
          ...kyakyaVisibilityProxy,
          requestId: req.requestId,
          path: `/admin/chat/decisions/${encodeURIComponent(req.params.decisionId)}`,
        });
        res.json(normalizeProxyObjectResponse(req, payload, "decision"));
      } catch (error) {
        if (error.notConfigured) {
          return res.status(502).json(notConfiguredResponse(req, error.message));
        }
        sendError(res, error, "failed to read Kyakya chat decision");
      }
    }
  );
  admin.get(
    "/kyakya/learning-patterns",
    requireAnyPermission("ai_supervision:view", "accounting_reviews:view"),
    async (req, res) => {
      try {
        const payload = await fetchKyakyaVisibility({
          ...kyakyaVisibilityProxy,
          requestId: req.requestId,
          path: "/admin/chat/patterns",
          query: req.query,
        });
        res.json(normalizeProxyListResponse(req, payload, ["patterns"]));
      } catch (error) {
        if (error.notConfigured) {
          return res.status(502).json(notConfiguredResponse(req, error.message));
        }
        sendError(res, error, "failed to read Kyakya learning patterns");
      }
    }
  );
  admin.get(
    "/kyakya/chat/documents",
    requireAnyPermission("ai_reasoning:view", "ai_supervision:view"),
    async (req, res) => {
      try {
        const payload = await fetchKyakyaVisibility({
          ...kyakyaVisibilityProxy,
          requestId: req.requestId,
          path: "/admin/chat/documents",
          query: req.query,
        });
        res.json(normalizeProxyListResponse(req, payload, ["attachments", "documents"]));
      } catch (error) {
        if (error.notConfigured) {
          return res.status(502).json(notConfiguredResponse(req, error.message));
        }
        sendError(res, error, "failed to read Kyakya chat documents");
      }
    }
  );
  admin.get(
    "/kyakya/chat/documents/:documentId",
    requireAnyPermission("ai_reasoning:view", "ai_supervision:view"),
    async (req, res) => {
      try {
        const payload = await fetchKyakyaVisibility({
          ...kyakyaVisibilityProxy,
          requestId: req.requestId,
          path: `/admin/chat/documents/${encodeURIComponent(req.params.documentId)}`,
        });
        const normalized = payload?.document
          ? "document"
          : payload?.attachment
            ? "attachment"
            : "data";
        res.json(normalizeProxyObjectResponse(req, payload, normalized));
      } catch (error) {
        if (error.notConfigured) {
          return res.status(502).json(notConfiguredResponse(req, error.message));
        }
        sendError(res, error, "failed to read Kyakya chat document");
      }
    }
  );

  admin.get("/businesses/:businessId/product/dashboard-summary", requirePermission("businesses:view"), async (req, res) => {
    try {
      const businessId = idParam(req.params.businessId, "businessId");
      const payload = await fetchKyakyaVisibility({
        ...kyakyaVisibilityProxy,
        requestId: req.requestId,
        path: "/dashboard/summary",
        headers: { "x-business-id": String(businessId) },
      });
      res.json(objectResponse(req, payload));
    } catch (error) {
      if (error.notConfigured) {
        return res.status(502).json(notConfiguredResponse(req, error.message));
      }
      sendError(res, error, "failed to read product dashboard summary");
    }
  });

  admin.get("/businesses/:businessId/product/activity", requirePermission("activity:view"), async (req, res) => {
    try {
      const businessId = idParam(req.params.businessId, "businessId");
      const payload = await fetchKyakyaVisibility({
        ...kyakyaVisibilityProxy,
        requestId: req.requestId,
        path: "/activity",
        query: req.query,
        headers: { "x-business-id": String(businessId) },
      });
      res.json(objectResponse(req, payload));
    } catch (error) {
      if (error.notConfigured) {
        return res.status(502).json(notConfiguredResponse(req, error.message));
      }
      sendError(res, error, "failed to read product activity");
    }
  });

  admin.get("/businesses/:businessId/product/reports/:statement", requirePermission("reports:view"), async (req, res) => {
    try {
      const businessId = idParam(req.params.businessId, "businessId");
      const statementMap = {
        "profit-loss": "/reports/profit-loss",
        "balance-sheet": "/reports/balance-sheet",
        "cash-flow": "/reports/cash-flow",
        ratios: "/reports/ratios",
      };
      const statement = String(req.params.statement || "").trim().toLowerCase();
      const path = statementMap[statement];
      if (!path) throw httpError(400, "unsupported statement");
      const payload = await fetchKyakyaVisibility({
        ...kyakyaVisibilityProxy,
        requestId: req.requestId,
        path,
        query: req.query,
        headers: { "x-business-id": String(businessId) },
      });
      res.json(objectResponse(req, payload));
    } catch (error) {
      if (error.notConfigured) {
        return res.status(502).json(notConfiguredResponse(req, error.message));
      }
      sendError(res, error, "failed to read product report");
    }
  });

  admin.get("/businesses/:businessId/product/review-queue", requirePermission("accounting_reviews:view"), async (req, res) => {
    try {
      const businessId = idParam(req.params.businessId, "businessId");
      const payload = await fetchKyakyaVisibility({
        ...kyakyaVisibilityProxy,
        requestId: req.requestId,
        path: "/transactions/review",
        headers: { "x-business-id": String(businessId) },
      });
      res.json(objectResponse(req, payload));
    } catch (error) {
      if (error.notConfigured) {
        return res.status(502).json(notConfiguredResponse(req, error.message));
      }
      sendError(res, error, "failed to read product review queue");
    }
  });

  admin.get("/businesses/:businessId/product/review-context/:reviewItemId", requirePermission("accounting_reviews:view"), async (req, res) => {
    try {
      const businessId = idParam(req.params.businessId, "businessId");
      const payload = await fetchKyakyaVisibility({
        ...kyakyaVisibilityProxy,
        requestId: req.requestId,
        path: `/review/${encodeURIComponent(req.params.reviewItemId)}/context`,
        headers: { "x-business-id": String(businessId) },
      });
      res.json(objectResponse(req, payload));
    } catch (error) {
      if (error.notConfigured) {
        return res.status(502).json(notConfiguredResponse(req, error.message));
      }
      sendError(res, error, "failed to read product review context");
    }
  });

  admin.get("/businesses/:businessId/product/chat/today", requireAnyPermission("ai_reasoning:view", "ai_supervision:view"), async (req, res) => {
    try {
      const businessId = idParam(req.params.businessId, "businessId");
      const payload = await fetchKyakyaVisibility({
        ...kyakyaVisibilityProxy,
        requestId: req.requestId,
        path: "/chat/today",
        headers: { "x-business-id": String(businessId) },
      });
      res.json(objectResponse(req, payload));
    } catch (error) {
      if (error.notConfigured) {
        return res.status(502).json(notConfiguredResponse(req, error.message));
      }
      sendError(res, error, "failed to read product chat today");
    }
  });

  admin.get("/accounting-scenarios", requirePermission("ai_supervision:view"), accountingScenariosListHandler(db));
  admin.get("/accounting-scenarios/evaluation/latest", requirePermission("ai_supervision:view"), accountingScenarioLatestEvaluationHandler(db));
  admin.get("/accounting-scenarios/:scenarioKey", requirePermission("ai_supervision:view"), accountingScenarioDetailHandler(db));

  admin.get("/reviews", requirePermission("accounting_reviews:view"), reviewsHandler(db));
  admin.get("/businesses/:businessId/reviews", requirePermission("accounting_reviews:view"), reviewsHandler(db));
  admin.patch("/reviews/:reviewId", requirePermission("accounting_reviews:resolve"), async (req, res) => {
    try {
      requireReason(req);
      const allowedActions = new Set(["approve", "change_category", "assign_reviewer", "ask_customer_clarification", "mark_reviewed", "reopen"]);
      const action = String(req.body.action || "");
      if (!allowedActions.has(action)) {
        throw httpError(400, "unsupported review action");
      }
      if (action === "change_category" && !String(req.body.category || "").trim()) {
        throw httpError(400, "category is required for change_category");
      }
      const updated = await db.transaction(async (client) => {
        const reviewId = idParam(req.params.reviewId, "reviewId");
        const before = await client.query("SELECT * FROM transactions WHERE id = $1", [reviewId]);
        if (!before.rows[0]) throw httpError(404, "review item not found");
        const category = action === "change_category" ? req.body.category : before.rows[0]?.category;
        const needsFollowup = action === "reopen" || action === "ask_customer_clarification";
        const result = await client.query("UPDATE transactions SET category = COALESCE($2, category), needs_followup = $3 WHERE id = $1 RETURNING *", [reviewId, category, needsFollowup]);
        await writeAdminAudit(client, req, `review.${action}`, "review", req.params.reviewId, { beforeValue: before.rows[0], afterValue: result.rows[0], businessId: result.rows[0]?.business_id });
        return result.rows[0];
      });
      res.json(updated);
    } catch (error) {
      sendError(res, error, "failed to update review");
    }
  });

  admin.get("/businesses/:businessId/chat-logs", requirePermission("ai_reasoning:view"), async (req, res) => {
    try {
      const result = await db.query("SELECT * FROM chat_messages WHERE business_id = $1 ORDER BY created_at DESC LIMIT 200", [idParam(req.params.businessId, "businessId")]);
      res.json({ items: result.rows });
    } catch (error) {
      sendError(res, error, "failed to read chat logs");
    }
  });
  admin.get("/businesses/:businessId/chat", requirePermission("ai_reasoning:view"), async (req, res) => {
    try {
      const result = await db.query("SELECT * FROM chat_messages WHERE business_id = $1 ORDER BY created_at DESC LIMIT 200", [idParam(req.params.businessId, "businessId")]);
      res.json({ items: result.rows, data: result.rows, meta: meta(req) });
    } catch (error) {
      sendError(res, error, "failed to read chat");
    }
  });

  admin.get("/businesses/:businessId/ai-reasoning", requirePermission("ai_reasoning:view"), async (req, res) => {
    try {
      const result = await db.query(
        `
        SELECT *
        FROM ai_reasoning_records
        WHERE business_id = $1
        ORDER BY created_at DESC
        LIMIT 100;
        `,
        [idParam(req.params.businessId, "businessId")]
      );
      res.json({
        items: result.rows.map((row) => ({
          ...row,
          userMessage: row.original_message,
          parsedIntent: row.detected_intent,
          detectedAmount: row.parsed_fields?.amount ?? null,
          detectedVendorCustomer: row.parsed_fields?.counterparty ?? null,
          suggestedCategory: row.parsed_fields?.category ?? null,
          finalCategory: row.parsed_fields?.category ?? null,
          reviewRequired: row.posting_decision !== "post",
          reasoningSummary: row.suggested_follow_up || row.risk_reasons?.join?.(", ") || null,
          confidenceScore: row.confidence_score == null ? null : Number(row.confidence_score),
          confidenceBand: row.confidence_band,
          postingDecision: row.posting_decision,
          routingTarget: row.routing_target,
        })),
      });
    } catch (error) {
      if (isMissingTable(error)) {
        const result = await db.query("SELECT * FROM transactions WHERE business_id = $1 ORDER BY created_at DESC LIMIT 100", [idParam(req.params.businessId, "businessId")]);
        return res.json({ items: result.rows.map((row) => ({ userMessage: row.raw_message, parsedIntent: row.intent, detectedAmount: row.amount, detectedVendorCustomer: row.party, suggestedCategory: row.category, finalCategory: row.category, reviewRequired: row.needs_followup, reasoningSummary: row.followup_question || null })) });
      }
      sendError(res, error, "failed to read AI reasoning");
    }
  });

  admin.get("/classification-rules", requirePermission("industry_playbooks:view"), async (_req, res) => readTable(db, res, "classification_rules"));
  admin.post("/classification-rules", requirePermission("industry_playbooks:manage"), async (req, res) => {
    try {
      requireReason(req);
      const scope = enumValue(req.body.scope, ["global", "industry", "business"], "scope", "global");
      if (scope === "business" && !req.body.businessId) throw httpError(400, "businessId is required for business-scoped rules");
      if (scope === "industry" && !req.body.industry) throw httpError(400, "industry is required for industry-scoped rules");
      const created = await db.transaction(async (client) => {
        const result = await client.query("INSERT INTO classification_rules (scope, industry, business_id, condition, action, priority, enabled, created_by) VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6,$7,$8) RETURNING *", [scope, req.body.industry || null, req.body.businessId ? idParam(req.body.businessId, "businessId") : null, JSON.stringify(req.body.condition || {}), JSON.stringify(req.body.action || {}), Number(req.body.priority || 100), req.body.enabled !== false, req.admin.id]);
        await writeAdminAudit(client, req, "classification_rule.create", "classification_rule", result.rows[0].id, { afterValue: result.rows[0], businessId: result.rows[0].business_id });
        return result.rows[0];
      });
      res.status(201).json(created);
    } catch (error) {
      sendError(res, error, "failed to create classification rule");
    }
  });
  admin.patch("/classification-rules/:ruleId", requirePermission("industry_playbooks:manage"), async (req, res) => {
    try {
      requireReason(req);
      const updated = await db.transaction(async (client) => {
        const ruleId = idParam(req.params.ruleId, "ruleId");
        const before = await client.query("SELECT * FROM classification_rules WHERE id = $1", [ruleId]);
        if (!before.rows[0]) throw httpError(404, "classification rule not found");
        const result = await client.query("UPDATE classification_rules SET enabled = COALESCE($2, enabled), priority = COALESCE($3, priority), updated_at = NOW() WHERE id = $1 RETURNING *", [ruleId, req.body.enabled, req.body.priority == null ? null : Number(req.body.priority)]);
        await writeAdminAudit(client, req, "classification_rule.update", "classification_rule", req.params.ruleId, { beforeValue: before.rows[0], afterValue: result.rows[0], businessId: result.rows[0]?.business_id });
        return result.rows[0];
      });
      res.json(updated);
    } catch (error) {
      sendError(res, error, "failed to update classification rule");
    }
  });

  admin.get("/businesses/:businessId/uploads", requirePermission("uploads:view"), uploadsHandler(db));
  admin.get("/uploads", requirePermission("uploads:view"), uploadsListHandler(db));
  admin.post("/uploads/signed-url", requirePermission("uploads:retry"), (req, res) => {
    res.status(501).json(notConfiguredResponse(req, "Signed URL uploads are not configured yet."));
  });
  admin.get("/uploads/:uploadId", requirePermission("uploads:view"), uploadDetailHandler(db));
  admin.post("/uploads/:uploadId/retry", requirePermission("uploads:retry"), async (req, res) => {
    try {
      requireReason(req);
      const uploadId = idParam(req.params.uploadId, "uploadId");
      const existing = await db.query("SELECT * FROM uploads WHERE id = $1 LIMIT 1", [uploadId]).catch((error) => isMissingTable(error) ? { rows: [], notConfigured: true } : Promise.reject(error));
      if (existing.notConfigured) return res.status(501).json(notConfiguredResponse(req, "Upload parser storage is not configured yet."));
      if (!existing.rows[0]) throw httpError(404, "upload not found");
      await db.transaction(async (client) => writeAdminAudit(client, req, "upload.retry", "upload", req.params.uploadId, { beforeValue: existing.rows[0], businessId: existing.rows[0].business_id }));
      res.status(501).json(notConfiguredResponse(req, "Upload retry parser is not configured yet."));
    } catch (error) {
      sendError(res, error, "failed to retry upload");
    }
  });

  admin.get("/businesses/:businessId/activity", requirePermission("activity:view"), activityHandler(db));
  admin.get("/activity", requirePermission("activity:view"), activityHandler(db));
  admin.get("/businesses/:businessId/audit-log", requirePermission("audit_logs:view"), auditHandler(db));
  admin.get("/businesses/:businessId/audit", requirePermission("audit_logs:view"), auditHandler(db));
  admin.get("/audit", requirePermission("audit_logs:view"), auditHandler(db));
  admin.get("/businesses/:businessId/data-quality", requirePermission("data_quality:view"), dataQualityHandler(db));
  admin.get("/data-quality", requirePermission("data_quality:view"), dataQualityListHandler(db));
  admin.post("/businesses/:businessId/validate-ledger", requirePermission("data_quality:resolve"), async (req, res) => {
    try {
      requireReason(req);
      const businessId = idParam(req.params.businessId, "businessId");
      await db.transaction(async (client) => writeAdminAudit(client, req, "business.validate_ledger", "business", req.params.businessId, { businessId }));
      res.json(await accounting.runDataQualityChecks(db, businessId));
    } catch (error) {
      sendError(res, error, "failed to validate ledger");
    }
  });
  admin.post("/businesses/:businessId/recalculate", requirePermission("data_quality:resolve"), async (req, res) => {
    try {
      requireReason(req);
      const businessId = idParam(req.params.businessId, "businessId");
      await db.transaction(async (client) => writeAdminAudit(client, req, "business.recalculate", "business", req.params.businessId, { businessId }));
      res.json({ status: "queued", businessId });
    } catch (error) {
      sendError(res, error, "failed to queue recalculation");
    }
  });

  admin.get("/subscriptions", requirePermission("subscriptions:view"), subscriptionsHandler(db));
  admin.get("/plans", requirePermission("subscriptions:view"), (_req, res) => res.json({ plans: Object.entries(PLAN_LIMITS).map(([key, limits]) => ({ key, limits })) }));
  admin.get("/usage", requirePermission("usage:view"), usageListHandler(db));
	  admin.get("/demo-accounts", requirePermission("demo:view"), async (req, res) => {
	    try {
	      const { page, limit, offset } = pageParams(req.query);
	      const result = await db.query(
	        `
	        SELECT
	          businesses.*,
	          ${accountSegmentSql("businesses")} AS derived_account_segment,
	          ${metricsExcludedSql("businesses")} AS derived_excluded_from_metrics,
	          subscriptions.plan,
	          subscriptions.status AS subscription_status,
	          users.email AS owner_email,
	          users.name AS owner_name,
	          COUNT(DISTINCT transactions.id)::int AS transaction_count,
	          COUNT(DISTINCT accounting_review_items.id)::int AS review_count,
	          COUNT(*) OVER()::int AS total_count
	        FROM businesses
	        LEFT JOIN users ON users.id = businesses.user_id
	        LEFT JOIN subscriptions ON subscriptions.business_id = businesses.id
	        LEFT JOIN transactions ON transactions.business_id = businesses.id AND transactions.deleted_at IS NULL
	        LEFT JOIN accounting_review_items ON accounting_review_items.business_id = businesses.id
	        WHERE ${accountSegmentSql("businesses")} = 'demo'
	        GROUP BY businesses.id, subscriptions.plan, subscriptions.status, users.email, users.name
	        ORDER BY COALESCE(businesses.last_seeded_at, businesses.updated_at, businesses.created_at) DESC
	        LIMIT $1
	        OFFSET $2;
	        `,
	        [limit, offset]
	      );
	      const items = result.rows.map(stripCount).map(normalizeDemoAccountRow);
	      res.json(listResponse(req, { page, limit, total: Number(result.rows[0]?.total_count || 0), items }));
	    } catch (error) {
	      sendError(res, error, "failed to read demo accounts");
	    }
	  });
	  admin.post("/demo-accounts/:businessId/reset", requirePermission("demo:manage"), demoAction(db, "demo.reset"));
	  admin.post("/demo-accounts/:businessId/seed", requirePermission("demo:manage"), demoAction(db, "demo.seed"));
	  admin.post("/demo-accounts/:businessId/validate", requirePermission("demo:manage"), demoAction(db, "demo.validate"));
	  admin.post("/demo-accounts/:businessId/reseed", requirePermission("demo:manage"), demoReseedHandler(db));
  admin.get("/system-health", requirePermission("system_health:view"), async (req, res) => {
    try {
      await db.query("SELECT 1");
      const [failedUploads, dataQualityIssues] = await Promise.all([
        db.query("SELECT COUNT(*)::int AS count FROM uploads WHERE status IN ('failed', 'error')").catch((error) => isMissingTable(error) ? { rows: [{ count: 0 }], notConfigured: true } : Promise.reject(error)),
        db.query("SELECT COUNT(*)::int AS count FROM data_quality_issues WHERE status = 'open'").catch(() => ({ rows: [{ count: 0 }] })),
      ]);
      const health = {
        requestId: req.requestId,
        apiStatus: "ok",
        api: "ok",
        dbStatus: "ok",
        database: "ok",
        queueStatus: "not_configured",
        queue: "not_configured",
        aiProviderStatus: "not_configured",
        aiServiceStatus: "not_configured",
        ai: "not_configured",
        uploadParserStatus: failedUploads.notConfigured ? "not_configured" : "ok",
        uploadParser: failedUploads.notConfigured ? "not_configured" : "ok",
        billingWebhooks: "not_configured",
        notConfigured: [
          "queue",
          "aiProvider",
          "aiService",
          "billingWebhooks",
          ...(failedUploads.notConfigured ? ["uploadParser"] : []),
        ],
        errorRate: 0,
        failedJobs: Number(failedUploads.rows[0]?.count || 0),
        openDataQualityIssues: Number(dataQualityIssues.rows[0]?.count || 0),
        slowQueries: [],
        reportGenerationFailures: 0,
        reportGeneration: "ok",
        appVersion: "0.1.0",
        version: "0.1.0",
        environment: config.nodeEnv,
      };
      res.json(objectResponse(req, health));
    } catch (error) {
      sendError(res, error, "failed to read system health");
    }
  });

  app.use("/admin", admin);
  return app;
}

function reportHandler(db, fn) {
  return async (req, res) => {
    try {
      res.json(objectResponse(req, await fn(db, idParam(req.params.businessId, "businessId"), req.query)));
    } catch (error) {
      sendError(res, error, "failed to read report");
    }
  };
}

function meta(req, extra = {}) {
  return { requestId: req.requestId, generatedAt: new Date().toISOString(), ...extra };
}

function objectResponse(req, data, extraMeta = {}) {
  return { ...data, data, meta: meta(req, extraMeta) };
}

function listResponse(req, { page, limit, total, items }, extraMeta = {}) {
  const totalPages = limit ? Math.ceil(Number(total || 0) / limit) : 0;
  return {
    page,
    limit,
    total,
    items,
    data: items,
    pagination: { page, limit, total, totalPages },
    meta: meta(req, extraMeta),
  };
}

function notConfiguredResponse(req, message) {
  return {
    data: { status: "not_configured", message },
    meta: meta(req),
  };
}

function adminIdentity(admin) {
  return {
    id: `admin_${admin.id}`,
    numericId: admin.id,
    name: admin.name || null,
    email: admin.email,
    role: admin.role,
    avatar: null,
    permissions: ROLE_PERMISSIONS_FOR_ADMIN(admin.role),
  };
}

function ROLE_PERMISSIONS_FOR_ADMIN(role) {
  const permissions = require("./services/permissions").ROLE_PERMISSIONS[role] || [];
  return permissions.includes("*") ? require("./services/permissions").ALL_PERMISSIONS : permissions;
}

function accountSegmentSql(alias = "businesses") {
  return `COALESCE(NULLIF(${alias}.account_segment, ''), CASE WHEN LOWER(COALESCE(${alias}.stage, '')) = 'pilot' THEN 'pilot' WHEN LOWER(COALESCE(${alias}.stage, '')) = 'demo' THEN 'demo' ELSE 'customer' END)`;
}

function metricsExcludedSql(alias = "businesses") {
  return `COALESCE(${alias}.excluded_from_metrics, ${accountSegmentSql(alias)} = 'demo')`;
}

function normalizeAccountSegment(row) {
  const segment = row.derived_account_segment || row.account_segment || row.accountSegment || (String(row.stage || "").toLowerCase() === "pilot" ? "pilot" : String(row.stage || "").toLowerCase() === "demo" ? "demo" : "customer");
  return ACCOUNT_SEGMENTS.includes(segment) ? segment : "customer";
}

function addBusinessSegmentFilters(req, params, filters, alias = "businesses") {
  if (req.query?.segment) {
    params.push(enumValue(req.query.segment, ACCOUNT_SEGMENTS, "segment"));
    filters.push(`${accountSegmentSql(alias)} = $${params.length}`);
    return;
  }
  if (req.query?.includeDemo !== "true") {
    filters.push(`NOT ${metricsExcludedSql(alias)}`);
    filters.push(`${accountSegmentSql(alias)} <> 'demo'`);
  }
}

function normalizeBusinessRow(row) {
  const currency = row.currency || "USD";
  const country = row.address_country || row.country || "US";
  const normalizedCountry = country === "United States" ? "US" : country;
  const plan = row.plan || "free";
  const subscriptionStatus = row.subscription_status || row.subscriptionStatus || "inactive";
  const createdAt = row.created_at || row.createdAt || null;
  const lastActiveAt = row.last_active_at || row.updated_at || createdAt;
  const accountSegment = normalizeAccountSegment(row);
  const excludedFromMetrics = row.derived_excluded_from_metrics ?? row.excluded_from_metrics ?? row.excludedFromMetrics ?? accountSegment === "demo";
  return {
    ...row,
    id: row.id == null ? row.id : String(row.id),
    businessId: row.id == null ? row.id : String(row.id),
    currency,
    name: row.name || row.legal_entity_name || `Business ${row.id}`,
    ownerName: row.owner_name || row.ownerName || row.owner_email || row.ownerEmail || "Unknown owner",
    ownerEmail: row.owner_email || row.ownerEmail || null,
    industry: row.industry || row.business_type || row.type || "General",
    city: row.address_city || row.city || "",
    country: normalizedCountry,
    locale: row.locale || "en-US",
    fxToUsd: Number(row.fx_to_usd || row.fxToUsd || 1),
    plan,
    subscriptionStatus,
    onboardingStatus: row.onboarding_status || row.stage || "completed",
    dataHealth: row.data_health || "healthy",
    dataHealthScore: Number(row.data_health_score || 100),
    openReviews: Number(row.open_reviews || row.openReviews || 0),
    transactionCount: Number(row.transaction_count || row.transactionCount || 0),
	    mrr: Number(row.mrr || row.mrr_cents || 0),
	    accountSegment,
	    isPilot: accountSegment === "pilot" || Boolean(row.is_pilot || plan === "pilot"),
	    isDemo: accountSegment === "demo" || Boolean(row.is_demo),
	    excludedFromMetrics: Boolean(excludedFromMetrics),
	    demoScenarioKey: row.demo_scenario_key || row.demoScenarioKey || null,
	    lastSeededAt: row.last_seeded_at || row.lastSeededAt || null,
	    metricsNotice: accountSegment === "demo" ? "Demo account excluded from customer metrics." : null,
	    lastActiveAt,
    createdAt,
    planKey: plan,
    planDisplayName: planDisplayName(plan),
	  };
}

function normalizeDemoAccountRow(row) {
  const business = normalizeBusinessRow(row);
  return {
    id: business.id,
    businessId: business.businessId,
    name: business.name,
    industry: business.industry,
    businessType: row.business_type || row.type || business.industry,
    accountSegment: "demo",
    excludedFromMetrics: true,
    demoScenarioKey: business.demoScenarioKey,
    seedVersion: business.demoScenarioKey || "unversioned",
    lastSeededAt: business.lastSeededAt,
    seededBy: row.seeded_by_admin_id ? `admin_${row.seeded_by_admin_id}` : null,
    createdAt: business.createdAt,
    updatedAt: row.updated_at || null,
    transactionCount: Number(row.transaction_count || 0),
    reviewCount: Number(row.review_count || 0),
    dataHealth: business.dataHealth,
    dataHealthScore: business.dataHealthScore,
    status: row.last_seeded_at ? "fresh" : "stale",
    stage: row.stage || null,
    subscriptionStatus: business.subscriptionStatus,
  };
}

function businessProfilePatchFields(body) {
  const aliases = {
    name: "name",
    legalEntityName: "legal_entity_name",
    legal_entity_name: "legal_entity_name",
    industry: "industry",
    type: "type",
    businessType: "business_type",
    business_type: "business_type",
    stage: "stage",
    status: "status",
    businessEmail: "business_email",
    business_email: "business_email",
    businessPhone: "business_phone",
    business_phone: "business_phone",
    website: "website",
    defaultCurrency: "default_currency",
    default_currency: "default_currency",
    fiscalYearStart: "fiscal_year_start",
    fiscal_year_start: "fiscal_year_start",
    addressStreet: "address_street",
    address_street: "address_street",
    addressUnit: "address_unit",
    address_unit: "address_unit",
    addressCity: "address_city",
    address_city: "address_city",
    addressRegion: "address_region",
    address_region: "address_region",
    addressPostalCode: "address_postal_code",
    address_postal_code: "address_postal_code",
    addressCountry: "address_country",
    address_country: "address_country",
    timeZone: "time_zone",
    time_zone: "time_zone",
  };
  const seen = new Set();
  return Object.entries(aliases)
    .filter(([key]) => Object.prototype.hasOwnProperty.call(body, key))
    .map(([key, column]) => ({ column, value: body[key] }))
    .filter((field) => {
      if (seen.has(field.column)) return false;
      seen.add(field.column);
      return true;
    });
}

function normalizeAccountingReview(row = {}) {
  return {
    ...row,
    id: row.id == null ? row.id : String(row.id),
    businessId: row.business_id == null ? row.businessId : String(row.business_id),
    businessName: row.business_name || row.businessName || null,
    industry: row.industry || null,
    customerUserId: row.user_id == null ? row.customerUserId || null : String(row.user_id),
    originalMessage: row.original_message || row.originalMessage || null,
    detectedIntent: row.detected_intent || row.detectedIntent || null,
    parsedFields: row.parsed_fields || row.parsedFields || {},
    suggestedAccountingTreatment: row.suggested_accounting_treatment || row.suggestedAccountingTreatment || {},
    suggestedJournalEntry: row.suggested_journal_entry || row.suggestedJournalEntry || {},
    confidenceScore: row.confidence_score == null ? null : Number(row.confidence_score),
    confidenceBand: row.confidence_band || row.confidenceBand || null,
	    routingTarget: row.routing_target || row.routingTarget || "back_office",
	    businessAccountSegment: row.business_account_segment || row.businessAccountSegment || "customer",
	    isDemoBusiness: (row.business_account_segment || row.businessAccountSegment) === "demo",
	    isPilotBusiness: (row.business_account_segment || row.businessAccountSegment) === "pilot",
	    businessExcludedFromMetrics: Boolean(row.business_excluded_from_metrics || row.businessExcludedFromMetrics),
	    postingDecision: row.posting_decision || row.postingDecision || "back_office",
    matchedRuleKey: row.matched_rule_key || null,
    matchedPlaybookKey: row.matched_playbook_key || null,
    missingFields: row.missing_fields || [],
    ambiguityFlags: row.ambiguity_flags || [],
    riskReasons: row.risk_reasons || [],
    suggestedFollowUp: row.suggested_follow_up || null,
    assignedAdminId: row.assigned_admin_id == null ? null : String(row.assigned_admin_id),
    requiresLeadApproval: Boolean(row.requires_lead_approval),
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null,
  };
}

function normalizeAccountingScenario(row = {}) {
  return {
    id: row.id == null ? null : String(row.id),
    scenarioKey: row.scenario_key || row.scenarioKey || null,
    industry: row.industry || "general",
    title: row.title || "",
    customerPrompt: row.customer_prompt || row.customerPrompt || "",
    expectedIntent: row.expected_intent || row.expectedIntent || "",
    expectedPostingDecision: row.expected_posting_decision || row.expectedPostingDecision || "",
    expectedRoutingTarget: row.expected_routing_target ?? row.expectedRoutingTarget ?? null,
    expectedConfidenceBand: row.expected_confidence_band || row.expectedConfidenceBand || null,
    expectedFollowUp: row.expected_follow_up ?? row.expectedFollowUp ?? null,
    expectedDebits: row.expected_debits || row.expectedDebits || [],
    expectedCredits: row.expected_credits || row.expectedCredits || [],
    expectedAccounts: row.expected_accounts || row.expectedAccounts || [],
    expectedFinancialStatementImpact: row.expected_financial_statement_impact || row.expectedFinancialStatementImpact || {},
    riskReasons: row.risk_reasons || row.riskReasons || [],
    missingFields: row.missing_fields || row.missingFields || [],
    tags: row.tags || [],
    source: row.source || "seed",
    status: row.status || "active",
    createdAt: row.created_at || row.createdAt || null,
    updatedAt: row.updated_at || row.updatedAt || null,
  };
}

function planDisplayName(plan) {
  return {
    free: "Free",
    kyakya_plus: "Kyakya Plus",
    kyakya_pro: "Kyakya Pro",
    kyakya_pro_plus: "Kyakya Pro Plus",
  }[plan] || "Free";
}

function getIdempotentResponse(req, scope) {
  const key = req.headers["idempotency-key"];
  if (!key) return null;
  return IDEMPOTENCY_CACHE.get(`${scope}:${req.admin?.id}:${key}`);
}

function storeIdempotentResponse(req, scope, status, body) {
  const key = req.headers["idempotency-key"];
  if (!key) return;
  IDEMPOTENCY_CACHE.set(`${scope}:${req.admin?.id}:${key}`, { status, body, createdAt: Date.now() });
}

function enforceInternalAskRateLimit(req) {
  const key = `${req.admin?.id || "unknown"}`;
  const now = Date.now();
  const windowMs = 60_000;
  const max = 30;
  const hits = (INTERNAL_ASK_RATE_LIMIT.get(key) || []).filter((hit) => now - hit < windowMs);
  if (hits.length >= max) throw httpError(429, "internal Ask Kyakya rate limit exceeded");
  hits.push(now);
  INTERNAL_ASK_RATE_LIMIT.set(key, hits);
}

function adminUsersListHandler(db) {
  return async (req, res) => {
    try {
      const { page, limit, offset } = pageParams(req.query);
      const result = await db.query(
        `
        SELECT id, user_id, email, name, role, status, created_at, updated_at, last_login_at, COUNT(*) OVER()::int AS total_count
        FROM admin_users
        ORDER BY created_at DESC
        LIMIT $1
        OFFSET $2;
        `,
        [limit, offset]
      );
      res.json({ page, limit, total: Number(result.rows[0]?.total_count || 0), items: result.rows.map(stripCount) });
    } catch (error) {
      sendError(res, error, "failed to read admin users");
    }
  };
}

function summarySeriesHandler(db) {
  return async (req, res) => {
    try {
      const metric = enumValue(req.query.metric, ["businesses", "mrr", "bookkept_value", "transactions", "reviews", "failed_uploads", "data_issues"], "metric", "businesses");
      const range = enumValue(req.query.range, ["7d", "30d", "90d", "12m"], "range", "30d");
      const days = range === "7d" ? 7 : range === "90d" ? 90 : range === "12m" ? 365 : 30;
      let rows;
      if (metric === "businesses") {
        rows = await db.query(
          `
          SELECT day::date AS date, COUNT(businesses.id)::int AS value, NULL::numeric AS value_cents
          FROM generate_series(CURRENT_DATE - ($1::int - 1), CURRENT_DATE, INTERVAL '1 day') AS day
	          LEFT JOIN businesses ON businesses.created_at::date <= day::date
	            AND NOT ${metricsExcludedSql("businesses")}
          GROUP BY day
          ORDER BY day;
          `,
          [days]
        );
      } else if (metric === "transactions") {
        rows = await db.query(
          `
	          SELECT day::date AS date, COUNT(transactions.id) FILTER (WHERE businesses.id IS NOT NULL)::int AS value, NULL::numeric AS value_cents
          FROM generate_series(CURRENT_DATE - ($1::int - 1), CURRENT_DATE, INTERVAL '1 day') AS day
	          LEFT JOIN transactions ON transactions.created_at::date = day::date AND transactions.deleted_at IS NULL
	          LEFT JOIN businesses ON businesses.id = transactions.business_id
	            AND NOT ${metricsExcludedSql("businesses")}
          GROUP BY day
          ORDER BY day;
          `,
          [days]
        );
      } else if (metric === "bookkept_value") {
        rows = await db.query(
          `
	          SELECT day::date AS date,
	            COALESCE(SUM(ABS(transactions.amount)) FILTER (WHERE businesses.id IS NOT NULL), 0)::numeric AS value,
	            COALESCE(SUM(ABS(transactions.amount)) FILTER (WHERE businesses.id IS NOT NULL), 0)::numeric AS value_cents
          FROM generate_series(CURRENT_DATE - ($1::int - 1), CURRENT_DATE, INTERVAL '1 day') AS day
	          LEFT JOIN transactions ON transactions.created_at::date = day::date AND transactions.deleted_at IS NULL
	          LEFT JOIN businesses ON businesses.id = transactions.business_id
	            AND NOT ${metricsExcludedSql("businesses")}
          GROUP BY day
          ORDER BY day;
          `,
          [days]
        );
      } else if (metric === "reviews") {
        rows = await db.query(
          `
	          SELECT day::date AS date, COUNT(transactions.id) FILTER (WHERE businesses.id IS NOT NULL)::int AS value, NULL::numeric AS value_cents
          FROM generate_series(CURRENT_DATE - ($1::int - 1), CURRENT_DATE, INTERVAL '1 day') AS day
	          LEFT JOIN transactions ON transactions.created_at::date = day::date AND transactions.needs_followup = true AND transactions.deleted_at IS NULL
	          LEFT JOIN businesses ON businesses.id = transactions.business_id
	            AND NOT ${metricsExcludedSql("businesses")}
          GROUP BY day
          ORDER BY day;
          `,
          [days]
        );
      } else if (metric === "failed_uploads") {
        rows = await db.query(
          `
          SELECT day::date AS date, COUNT(uploads.id)::int AS value, NULL::numeric AS value_cents
          FROM generate_series(CURRENT_DATE - ($1::int - 1), CURRENT_DATE, INTERVAL '1 day') AS day
          LEFT JOIN uploads ON uploads.created_at::date = day::date AND uploads.status IN ('failed', 'error')
          GROUP BY day
          ORDER BY day;
          `,
          [days]
        ).catch((error) => isMissingTable(error) ? { rows: [] } : Promise.reject(error));
      } else if (metric === "data_issues") {
        rows = await db.query(
          `
          SELECT day::date AS date, COUNT(data_quality_issues.id)::int AS value, NULL::numeric AS value_cents
          FROM generate_series(CURRENT_DATE - ($1::int - 1), CURRENT_DATE, INTERVAL '1 day') AS day
          LEFT JOIN data_quality_issues ON data_quality_issues.detected_at::date = day::date
          GROUP BY day
          ORDER BY day;
          `,
          [days]
        ).catch(() => ({ rows: [] }));
      } else {
        rows = { rows: [] };
      }
      const data = rows.rows.map((row) => ({
        date: new Date(row.date).toISOString().slice(0, 10),
        value: Number(row.value || 0),
        valueCents: row.value_cents == null ? undefined : toCents(row.value),
      }));
      res.json({ data, meta: meta(req, { metric, range, currency: "USD" }) });
    } catch (error) {
      sendError(res, error, "failed to read summary series");
    }
  };
}

function businessOverviewHandler(db) {
  return async (req, res) => {
    try {
      const businessId = idParam(req.params.businessId, "businessId");
      const [business, tx, reviews, subscription, usage, uploads, quality, trialBalance, recentActivity] = await Promise.all([
	        db.query(
	          `
	          SELECT
	            *,
	            default_currency AS currency,
	            created_at AS updated_at,
	            ${accountSegmentSql("businesses")} AS derived_account_segment,
	            ${metricsExcludedSql("businesses")} AS derived_excluded_from_metrics
	          FROM businesses
	          WHERE id = $1
	          `,
	          [businessId]
	        ),
        db.query("SELECT COUNT(*)::int AS count, COALESCE(SUM(ABS(amount)), 0)::numeric AS value, MAX(created_at) AS last_active_at FROM transactions WHERE business_id = $1 AND deleted_at IS NULL", [businessId]),
        db.query("SELECT COUNT(*)::int AS count FROM transactions WHERE business_id = $1 AND deleted_at IS NULL AND needs_followup = true", [businessId]),
        getSubscription(db, businessId),
        getUsage(db, businessId),
        db.query("SELECT COUNT(*)::int AS count FROM uploads WHERE business_id = $1 AND status IN ('failed', 'error')", [businessId]).catch((error) => isMissingTable(error) ? { rows: [{ count: 0 }] } : Promise.reject(error)),
        db.query("SELECT COUNT(*)::int AS count FROM data_quality_issues WHERE business_id = $1 AND status = 'open'", [businessId]).catch(() => ({ rows: [{ count: 0 }] })),
        accounting.getTrialBalance(db, businessId).catch(() => ({ isBalanced: false })),
        db.query("SELECT * FROM transactions WHERE business_id = $1 AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 10", [businessId]).catch(() => ({ rows: [] })),
      ]);
      const currency = business.rows[0]?.currency || "USD";
      const value = Number(tx.rows[0]?.value || 0);
      const usd = convertAmountToUsdCents(value, { currency, fxToUsd: 1 });
	      const businessRow = business.rows[0] ? normalizeBusinessRow(business.rows[0]) : { id: String(businessId), businessId: String(businessId), currency };
	      const overview = {
	        business: businessRow,
        subscription,
        usage,
        recentActivity: recentActivity.rows.map(transactionSummary),
        businessId: String(businessId),
        transactionCount: Number(tx.rows[0]?.count || 0),
        reviewCount: Number(reviews.rows[0]?.count || 0),
        openReviewCount: Number(reviews.rows[0]?.count || 0),
        mrrCents: 0,
        currency,
        dataHealthScore: Math.max(0, 100 - Number(quality.rows[0]?.count || 0) * 10),
        ledgerStatus: trialBalance.isBalanced ? "balanced" : "out_of_balance",
        lastActiveAt: tx.rows[0]?.last_active_at || business.rows[0]?.updated_at || null,
        bookkeptValueCents: toCents(value),
        bookkeptValueUsdCents: usd.amountUsdCents,
        fxToUsd: usd.fxToUsd,
        fxStatus: usd.fxStatus,
        failedUploadCount: Number(uploads.rows[0]?.count || 0),
        dataQualityIssueCount: Number(quality.rows[0]?.count || 0),
	        planKey: subscription.plan,
	        planDisplayName: planDisplayName(subscription.plan),
	        accountSegment: businessRow.accountSegment,
	        isDemo: businessRow.isDemo,
	        isPilot: businessRow.isPilot,
	        excludedFromMetrics: businessRow.excludedFromMetrics,
	        demoScenarioKey: businessRow.demoScenarioKey,
	        lastSeededAt: businessRow.lastSeededAt,
	        metricsNotice: businessRow.metricsNotice,
	      };
      res.json(objectResponse(req, overview));
    } catch (error) {
      sendError(res, error, "failed to read business overview");
    }
  };
}

function accountingScenariosListHandler(db) {
  return async (req, res) => {
    try {
      const { page, limit, offset } = pageParams(req.query);
      const filters = ["status = 'active'"];
      const params = [];
      if (req.query.industry) {
        params.push(String(req.query.industry));
        filters.push(`industry = $${params.length}`);
      }
      if (req.query.search) {
        params.push(`%${String(req.query.search).toLowerCase()}%`);
        filters.push(`(LOWER(title) LIKE $${params.length} OR LOWER(customer_prompt) LIKE $${params.length} OR LOWER(scenario_key) LIKE $${params.length})`);
      }
      const result = await db.query(
        `
        SELECT *, COUNT(*) OVER()::int AS total_count
        FROM accounting_scenarios
        WHERE ${filters.join(" AND ")}
        ORDER BY industry, scenario_key
        LIMIT $${params.length + 1}
        OFFSET $${params.length + 2};
        `,
        [...params, limit, offset]
      ).catch((error) => isMissingTable(error) ? { rows: [] } : Promise.reject(error));
      res.json(listResponse(req, { page, limit, total: Number(result.rows[0]?.total_count || 0), items: result.rows.map(stripCount).map(normalizeAccountingScenario) }));
    } catch (error) {
      sendError(res, error, "failed to read accounting scenarios");
    }
  };
}

function accountingScenarioDetailHandler(db) {
  return async (req, res) => {
    try {
      const result = await db.query(
        `
        SELECT *
        FROM accounting_scenarios
        WHERE scenario_key = $1
        LIMIT 1;
        `,
        [String(req.params.scenarioKey || "")]
      ).catch((error) => isMissingTable(error) ? { rows: [] } : Promise.reject(error));
      if (!result.rows[0]) throw httpError(404, "accounting scenario not found");
      res.json(objectResponse(req, normalizeAccountingScenario(result.rows[0])));
    } catch (error) {
      sendError(res, error, "failed to read accounting scenario");
    }
  };
}

function accountingScenarioLatestEvaluationHandler(db) {
  return async (req, res) => {
    try {
      const latest = await db.query(
        `
        SELECT run_id
        FROM accounting_scenario_evaluations
        ORDER BY created_at DESC
        LIMIT 1;
        `
      ).catch((error) => isMissingTable(error) ? { rows: [] } : Promise.reject(error));
      const runId = latest.rows[0]?.run_id;
      if (!runId) return res.json(objectResponse(req, { runId: null, total: 0, passed: 0, failed: 0, items: [] }));
      const rows = await db.query(
        `
        SELECT *
        FROM accounting_scenario_evaluations
        WHERE run_id = $1
        ORDER BY scenario_key;
        `,
        [runId]
      );
      const items = rows.rows.map((row) => ({
        scenarioKey: row.scenario_key,
        passed: Boolean(row.passed),
        expected: row.expected || {},
        actual: row.actual || {},
        mismatches: row.mismatches || [],
        createdAt: row.created_at || null,
      }));
      res.json(objectResponse(req, {
        runId,
        total: items.length,
        passed: items.filter((item) => item.passed).length,
        failed: items.filter((item) => !item.passed).length,
        items,
      }));
    } catch (error) {
      sendError(res, error, "failed to read accounting scenario evaluation");
    }
  };
}

function usersListHandler(db) {
  return async (req, res) => {
    try {
      const { page, limit, offset } = pageParams(req.query);
      const params = [];
      const filters = [];
      if (req.query.search) {
        params.push(`%${String(req.query.search).toLowerCase()}%`);
        filters.push(`(LOWER(email) LIKE $${params.length} OR LOWER(COALESCE(name, '')) LIKE $${params.length})`);
      }
      const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
      const result = await db.query(
        `SELECT id, email, name, created_at, updated_at, COUNT(*) OVER()::int AS total_count FROM users ${where} ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, offset]
      );
      res.json(listResponse(req, { page, limit, total: Number(result.rows[0]?.total_count || 0), items: result.rows.map(stripCount) }));
    } catch (error) {
      sendError(res, error, "failed to read users");
    }
  };
}

function userInviteHandler(db) {
  return async (req, res) => {
    try {
      requireReason(req);
      const email = String(req.body.email || "").trim().toLowerCase();
      if (!email) throw httpError(400, "email is required");
      await db.transaction(async (client) => writeAdminAudit(client, req, "user.invite", "user", email, { afterValue: { email, role: req.body.role || null } }));
      res.status(202).json(objectResponse(req, { email, deliveryStatus: "not_configured", status: "invite_draft_created" }));
    } catch (error) {
      sendError(res, error, "failed to invite user");
    }
  };
}

function userSuspendHandler(db) {
  return async (req, res) => {
    try {
      requireReason(req);
      const userId = idParam(req.params.userId, "userId");
      await db.transaction(async (client) => writeAdminAudit(client, req, "user.suspend", "user", userId));
      res.json(objectResponse(req, { userId: String(userId), status: "suspend_recorded", deliveryStatus: "not_configured" }));
    } catch (error) {
      sendError(res, error, "failed to suspend user");
    }
  };
}

function userResendInviteHandler(db) {
  return async (req, res) => {
    try {
      requireReason(req);
      const userId = idParam(req.params.userId, "userId");
      await db.transaction(async (client) => writeAdminAudit(client, req, "user.resend_invite", "user", userId));
      res.status(202).json(objectResponse(req, { userId: String(userId), deliveryStatus: "not_configured" }));
    } catch (error) {
      sendError(res, error, "failed to resend invite");
    }
  };
}

function userRoleHandler(db) {
  return async (req, res) => {
    try {
      requireReason(req);
      const userId = idParam(req.params.userId, "userId");
      await db.transaction(async (client) => writeAdminAudit(client, req, "user.role", "user", userId, { afterValue: { role: req.body.role || null } }));
      res.json(objectResponse(req, { userId: String(userId), role: req.body.role || null, status: "role_change_recorded" }));
    } catch (error) {
      sendError(res, error, "failed to change user role");
    }
  };
}

function businessReportsHandler(db) {
  return async (req, res) => {
    try {
      const businessId = idParam(req.params.businessId, "businessId");
      const [profitLoss, balanceSheet, cashFlow, ratios] = await Promise.all([
        reports.profitLoss(db, businessId, req.query),
        reports.balanceSheet(db, businessId, req.query),
        reports.cashFlow(db, businessId, req.query),
        reports.ratios(db, businessId, req.query),
      ]);
      res.json(objectResponse(req, { profitLoss, balanceSheet, cashFlow, ratios }));
    } catch (error) {
      sendError(res, error, "failed to read reports");
    }
  };
}

function adminUsersCreateHandler(db) {
  return async (req, res) => {
    try {
      const reason = requireReason(req);
      const email = String(req.body.email || "").trim().toLowerCase();
      const role = enumValue(req.body.role, ROLES, "role", "read_only_admin");
      const name = String(req.body.name || "").trim() || null;
      const status = enumValue(req.body.status, ["active", "invited", "disabled"], "status", "invited");
      if (!email) throw httpError(400, "email is required");
      const password = req.body.password ? String(req.body.password) : "";
      if (password && password.length < 12) throw httpError(400, "password must be at least 12 characters");
      const passwordHash = password ? await bcrypt.hash(password, 12) : null;
      const created = await db.transaction(async (client) => {
        const result = await client.query(
          `
          INSERT INTO admin_users (email, password_hash, name, role, status, created_at, updated_at)
          VALUES ($1,$2,$3,$4,$5,NOW(),NOW())
          RETURNING id, user_id, email, name, role, status, created_at, updated_at, last_login_at;
          `,
          [email, passwordHash, name, role, status]
        );
        await writeAdminAudit(client, req, "admin_user.create", "admin_user", result.rows[0].id, { afterValue: result.rows[0] });
        return result.rows[0];
      });
      res.status(201).json(created);
    } catch (error) {
      sendError(res, error, "failed to create admin user");
    }
  };
}

function adminUsersUpdateHandler(db) {
  return async (req, res) => {
    try {
      requireReason(req);
      const adminId = idParam(req.params.adminId, "adminId");
      const role = req.body.role ? enumValue(req.body.role, ROLES, "role") : null;
      const status = req.body.status ? enumValue(req.body.status, ["active", "invited", "disabled"], "status") : null;
      const name = req.body.name == null ? null : String(req.body.name).trim();
      const updated = await db.transaction(async (client) => {
        const before = await client.query("SELECT id, user_id, email, name, role, status, created_at, updated_at, last_login_at FROM admin_users WHERE id = $1", [adminId]);
        if (!before.rows[0]) throw httpError(404, "admin user not found");
        const result = await client.query(
          `
          UPDATE admin_users
          SET role = COALESCE($2, role),
              status = COALESCE($3, status),
              name = COALESCE($4, name),
              updated_at = NOW()
          WHERE id = $1
          RETURNING id, user_id, email, name, role, status, created_at, updated_at, last_login_at;
          `,
          [adminId, role, status, name || null]
        );
        await writeAdminAudit(client, req, "admin_user.update", "admin_user", adminId, { beforeValue: before.rows[0], afterValue: result.rows[0] });
        return result.rows[0];
      });
      res.json(updated);
    } catch (error) {
      sendError(res, error, "failed to update admin user");
    }
  };
}

function accountingOpsSummaryHandler(db) {
  return async (req, res) => {
    try {
      const adminId = req.admin.id;
      const countParams = [adminId];
      const countSegmentFilters = [];
      addBusinessSegmentFilters(req, countParams, countSegmentFilters, "businesses");
      const countSegmentWhere = countSegmentFilters.length ? `AND ${countSegmentFilters.join(" AND ")}` : "";
      const segmentParams = [];
      const segmentFilters = [];
      addBusinessSegmentFilters(req, segmentParams, segmentFilters, "businesses");
      const segmentWhere = segmentFilters.length ? `AND ${segmentFilters.join(" AND ")}` : "";
      const [counts, confidence, resolution, reasons, interventions] = await Promise.all([
        db.query(
          `
          SELECT
            COUNT(*) FILTER (WHERE assigned_admin_id = $1 AND status NOT IN ('posted', 'resolved', 'ignored'))::int AS assigned_to_me,
            COUNT(*) FILTER (WHERE status = 'new')::int AS new_reviews,
            COUNT(*) FILTER (WHERE confidence_band = 'low')::int AS low_confidence_items,
            COUNT(*) FILTER (WHERE status = 'waiting_on_customer')::int AS waiting_on_customer,
            COUNT(*) FILTER (WHERE status = 'ready_to_post')::int AS ready_to_post,
            COUNT(*) FILTER (WHERE status = 'posted' AND updated_at >= CURRENT_DATE)::int AS posted_today,
            COUNT(*) FILTER (WHERE status = 'escalated')::int AS escalated_items,
            COUNT(*) FILTER (WHERE status = 'pending_lead_approval')::int AS pending_lead_approval
	          FROM accounting_review_items
	          LEFT JOIN businesses ON businesses.id = accounting_review_items.business_id
	          WHERE accounting_review_items.routing_target = 'back_office'
	            ${countSegmentWhere};
	          `,
	          countParams
	        ),
	        db.query(`
	          SELECT COALESCE(AVG(confidence_score), 0)::numeric AS average
	          FROM accounting_review_items
	          LEFT JOIN businesses ON businesses.id = accounting_review_items.business_id
	          WHERE accounting_review_items.routing_target = 'back_office'
	            ${segmentWhere};
	        `, segmentParams),
	        db.query(`
	          SELECT COALESCE(AVG(EXTRACT(EPOCH FROM (resolved_at - accounting_review_items.created_at))), 0)::numeric AS seconds
	          FROM accounting_review_items
	          LEFT JOIN businesses ON businesses.id = accounting_review_items.business_id
	          WHERE accounting_review_items.routing_target = 'back_office'
	            AND resolved_at IS NOT NULL
	            ${segmentWhere};
	        `, segmentParams),
	        db.query(
	          `
	          SELECT reason, COUNT(*)::int AS count
	          FROM accounting_review_items
	          LEFT JOIN businesses ON businesses.id = accounting_review_items.business_id,
	          LATERAL jsonb_array_elements_text(risk_reasons) AS reason
	          WHERE accounting_review_items.routing_target = 'back_office'
	            ${segmentWhere}
	          GROUP BY reason
	          ORDER BY count DESC
	          LIMIT 10;
	          `,
	          segmentParams
	        ),
	        db.query(`
	          SELECT bookkeeper_interventions.*
	          FROM bookkeeper_interventions
	          LEFT JOIN businesses ON businesses.id = bookkeeper_interventions.business_id
	          WHERE TRUE ${segmentWhere}
	          ORDER BY bookkeeper_interventions.created_at DESC
	          LIMIT 10;
	        `, segmentParams),
      ]);
      const row = counts.rows[0] || {};
      const summary = {
        assignedToMe: Number(row.assigned_to_me || 0),
        newReviews: Number(row.new_reviews || 0),
        lowConfidenceItems: Number(row.low_confidence_items || 0),
        waitingOnCustomer: Number(row.waiting_on_customer || 0),
        readyToPost: Number(row.ready_to_post || 0),
        postedToday: Number(row.posted_today || 0),
        averageKyakyaConfidence: Number(confidence.rows[0]?.average || 0),
        averageResolutionTime: Number(resolution.rows[0]?.seconds || 0),
        escalatedItems: Number(row.escalated_items || 0),
        pendingLeadApproval: Number(row.pending_lead_approval || 0),
        rulesCreatedThisWeek: 0,
        topReviewReasons: reasons.rows,
        recentInterventions: interventions.rows,
      };
      res.json(objectResponse(req, summary));
    } catch (error) {
      sendError(res, error, "failed to read accounting ops summary");
    }
  };
}

function accountingOpsReviewsHandler(db, defaults = {}) {
  return async (req, res) => {
    try {
      const { page, limit, offset } = pageParams(req.query);
	      const params = ["back_office"];
	      const filters = ["COALESCE(routing_target, 'back_office') = $1"];
      const businessId = req.query.businessId || defaults.businessId;
      if (businessId) {
        params.push(idParam(businessId, "businessId"));
	        filters.push(`accounting_review_items.business_id = $${params.length}`);
      }
      const confidenceBand = req.query.confidenceBand || defaults.confidenceBand;
      if (confidenceBand) {
        params.push(enumValue(confidenceBand, ["high", "medium", "low"], "confidenceBand"));
	        filters.push(`accounting_review_items.confidence_band = $${params.length}`);
      }
      const statuses = req.query.status ? [req.query.status] : defaults.statuses;
      if (statuses?.length) {
        const validated = statuses.map((status) => enumValue(status, accountingOps.REVIEW_STATUSES, "status"));
        params.push(validated);
	        filters.push(`accounting_review_items.status = ANY($${params.length}::text[])`);
      }
      if (req.query.assignedToMe === "true") {
        params.push(req.admin.id);
	        filters.push(`accounting_review_items.assigned_admin_id = $${params.length}`);
	      }
	      addBusinessSegmentFilters(req, params, filters, "businesses");
	      const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
	      const result = await db.query(
	        `
	        SELECT
	          accounting_review_items.*,
	          ${accountSegmentSql("businesses")} AS business_account_segment,
	          ${metricsExcludedSql("businesses")} AS business_excluded_from_metrics,
	          COUNT(*) OVER()::int AS total_count
	        FROM accounting_review_items
	        LEFT JOIN businesses ON businesses.id = accounting_review_items.business_id
	        ${where}
	        ORDER BY accounting_review_items.priority DESC, accounting_review_items.created_at DESC
        LIMIT $${params.length + 1}
        OFFSET $${params.length + 2};
        `,
        [...params, limit, offset]
      );
      const items = result.rows.map(stripCount).map(normalizeAccountingReview);
      res.json(listResponse(req, { page, limit, total: Number(result.rows[0]?.total_count || 0), items }));
    } catch (error) {
      sendError(res, error, "failed to read accounting reviews");
    }
  };
}

function accountingOpsReviewDetailHandler(db) {
  return async (req, res) => {
    try {
      const reviewId = idParam(req.params.reviewId, "reviewId");
      const [review, interventions, clarifications] = await Promise.all([
	        db.query(`
	          SELECT
	            accounting_review_items.*,
	            ${accountSegmentSql("businesses")} AS business_account_segment,
	            ${metricsExcludedSql("businesses")} AS business_excluded_from_metrics
	          FROM accounting_review_items
	          LEFT JOIN businesses ON businesses.id = accounting_review_items.business_id
	          WHERE accounting_review_items.id = $1
	            AND COALESCE(accounting_review_items.routing_target, 'back_office') = 'back_office'
	        `, [reviewId]),
        db.query("SELECT * FROM bookkeeper_interventions WHERE review_item_id = $1 ORDER BY created_at DESC", [reviewId]),
        db.query("SELECT * FROM customer_clarification_requests WHERE review_item_id = $1 ORDER BY created_at DESC", [reviewId]),
      ]);
      if (!review.rows[0]) throw httpError(404, "accounting review not found");
      const detail = { review: normalizeAccountingReview(review.rows[0]), interventions: interventions.rows, clarifications: clarifications.rows };
      res.json(objectResponse(req, detail));
    } catch (error) {
      sendError(res, error, "failed to read accounting review");
    }
  };
}

function accountingOpsAssignHandler(db) {
  return async (req, res) => {
    try {
      const reason = requireReason(req);
      const reviewId = idParam(req.params.reviewId, "reviewId");
      const assignedAdminId = idParam(req.body.assignedAdminId || req.body.assigned_admin_id || req.admin.id, "assignedAdminId");
      const updated = await db.transaction(async (client) => {
        const before = await client.query("SELECT * FROM accounting_review_items WHERE id = $1 AND COALESCE(routing_target, 'back_office') = 'back_office'", [reviewId]);
        if (!before.rows[0]) throw httpError(404, "accounting review not found");
        const result = await client.query(
          "UPDATE accounting_review_items SET assigned_admin_id = $2, status = 'assigned', updated_at = NOW() WHERE id = $1 RETURNING *",
          [reviewId, assignedAdminId]
        );
        await createAccountingIntervention(client, req, result.rows[0], "approved_kyakya_suggestion", { assignedAdminId }, reason);
        await writeAdminAudit(client, req, "accounting_review.assign", "accounting_review", reviewId, { beforeValue: before.rows[0], afterValue: result.rows[0], businessId: result.rows[0].business_id });
        return result.rows[0];
      });
      res.json(updated);
    } catch (error) {
      sendError(res, error, "failed to assign accounting review");
    }
  };
}

function accountingOpsStatusHandler(db) {
  return async (req, res) => {
    try {
      const reason = requireReason(req);
      const reviewId = idParam(req.params.reviewId, "reviewId");
      if (!req.body.status) throw httpError(400, "status is required");
      const status = enumValue(req.body.status, accountingOps.REVIEW_STATUSES, "status");
      const updated = await db.transaction(async (client) => {
        const before = await client.query("SELECT * FROM accounting_review_items WHERE id = $1 AND COALESCE(routing_target, 'back_office') = 'back_office'", [reviewId]);
        const review = before.rows[0];
        if (!review) throw httpError(404, "accounting review not found");
        const highRisk = review.requires_lead_approval || accountingOps.isHighRiskReview(review);
        const leadApproval = status === "ready_to_post" && highRisk;
        if (leadApproval && !hasPermission(req.admin.role, "accounting_reviews:approve_high_risk")) {
          throw httpError(403, "high-risk review requires accounting lead approval", "FORBIDDEN_ROLE");
        }
        const result = await client.query(
          `
          UPDATE accounting_review_items
          SET status = $2,
              approved_by_admin_id = CASE WHEN $3 THEN $4 ELSE approved_by_admin_id END,
              updated_at = NOW(),
              resolved_at = CASE WHEN $2 IN ('resolved', 'posted', 'ignored') THEN NOW() ELSE resolved_at END
          WHERE id = $1
          RETURNING *;
          `,
          [reviewId, status, leadApproval, req.admin.id]
        );
        await createAccountingIntervention(client, req, result.rows[0], leadApproval ? "approved_by_accounting_lead" : interventionForStatus(status), { status }, reason);
        await writeAdminAudit(client, req, "accounting_review.status", "accounting_review", reviewId, { beforeValue: before.rows[0], afterValue: result.rows[0], businessId: result.rows[0].business_id });
        return result.rows[0];
      });
      res.json(objectResponse(req, normalizeAccountingReview(updated)));
    } catch (error) {
      sendError(res, error, "failed to update accounting review status");
    }
  };
}

function accountingOpsResolveHandler(db) {
  return async (req, res) => {
    try {
      const reason = requireReason(req);
      const reviewId = idParam(req.params.reviewId, "reviewId");
      const updated = await db.transaction(async (client) => {
        const before = await client.query("SELECT * FROM accounting_review_items WHERE id = $1 AND COALESCE(routing_target, 'back_office') = 'back_office'", [reviewId]);
        if (!before.rows[0]) throw httpError(404, "accounting review not found");
        const result = await client.query("UPDATE accounting_review_items SET status = 'resolved', resolved_at = NOW(), updated_at = NOW() WHERE id = $1 RETURNING *", [reviewId]);
        await createAccountingIntervention(client, req, result.rows[0], "resolved_without_posting", req.body.decision || {}, reason);
        await writeAdminAudit(client, req, "accounting_review.resolve", "accounting_review", reviewId, { beforeValue: before.rows[0], afterValue: result.rows[0], businessId: result.rows[0].business_id });
        return result.rows[0];
      });
      res.json(objectResponse(req, normalizeAccountingReview(updated)));
    } catch (error) {
      sendError(res, error, "failed to resolve accounting review");
    }
  };
}

function accountingOpsPostHandler(db) {
  return async (req, res) => {
    try {
      const reason = requireReason(req);
      const cached = getIdempotentResponse(req, "accounting_review.post");
      if (cached) return res.status(cached.status).json(cached.body);
      const reviewId = idParam(req.params.reviewId, "reviewId");
      const result = await db.transaction(async (client) => {
        const before = await client.query("SELECT * FROM accounting_review_items WHERE id = $1 AND COALESCE(routing_target, 'back_office') = 'back_office'", [reviewId]);
        const review = before.rows[0];
        if (!review) throw httpError(404, "accounting review not found");
        const highRisk = review.requires_lead_approval || accountingOps.isHighRiskReview(review);
        const canApproveHighRisk = hasPermission(req.admin.role, "accounting_reviews:approve_high_risk");
        if (highRisk && !review.approved_by_admin_id && !canApproveHighRisk) {
          throw httpError(403, "high-risk review requires accounting lead approval before posting", "FORBIDDEN_ROLE");
        }
        const suggested = review.suggested_journal_entry || {};
        const lines = req.body.lines || suggested.lines || suggested.entries;
        const created = await accounting.createJournalEntry(client, review.business_id, {
          date: req.body.date,
          reason,
          memo: req.body.memo || suggested.memo || `Accounting review ${reviewId}`,
          sourceType: "admin_adjustment",
          lines,
        }, req.admin.id);
        const updated = await client.query(
          `
          UPDATE accounting_review_items
          SET status = 'posted',
              approved_by_admin_id = COALESCE(approved_by_admin_id, $2),
              resolved_at = NOW(),
              updated_at = NOW()
          WHERE id = $1
          RETURNING *;
          `,
          [reviewId, canApproveHighRisk ? req.admin.id : null]
        );
        await createAccountingIntervention(client, req, updated.rows[0], "posted_journal_entry", { journalEntry: created.journalEntry, ledgerEntries: created.ledgerEntries }, reason, { postedTransactionId: created.journalEntry.id, postedJournalId: created.journalEntry.id });
        await writeAdminAudit(client, req, "accounting_review.post", "accounting_review", reviewId, { beforeValue: review, afterValue: { review: updated.rows[0], posted: created }, businessId: review.business_id });
        return { review: updated.rows[0], posted: created };
      });
      storeIdempotentResponse(req, "accounting_review.post", 201, result);
      res.status(201).json(objectResponse(req, result));
    } catch (error) {
      sendError(res, error, "failed to post accounting review");
    }
  };
}

function accountingOpsInterventionHandler(db) {
  return async (req, res) => {
    try {
      const reason = requireReason(req);
      const reviewId = idParam(req.params.reviewId || req.body.reviewItemId || req.body.review_item_id, "reviewId");
      if (!req.body.interventionType && !req.body.intervention_type && !req.body.type) throw httpError(400, "interventionType is required");
      const interventionType = enumValue(req.body.interventionType || req.body.intervention_type || req.body.type, accountingOps.INTERVENTION_TYPES, "interventionType");
      const created = await db.transaction(async (client) => {
        const review = await client.query("SELECT * FROM accounting_review_items WHERE id = $1 AND COALESCE(routing_target, 'back_office') = 'back_office'", [reviewId]);
        if (!review.rows[0]) throw httpError(404, "accounting review not found");
        const intervention = await createAccountingIntervention(client, req, review.rows[0], interventionType, req.body.humanDecision || req.body.human_decision || {}, reason);
        await writeAdminAudit(client, req, "accounting_review.intervention", "accounting_review", reviewId, { afterValue: intervention, businessId: review.rows[0].business_id });
        return intervention;
      });
      res.status(201).json(objectResponse(req, created));
    } catch (error) {
      sendError(res, error, "failed to create accounting intervention");
    }
  };
}

function accountingOpsInterventionsHandler(db) {
  return async (req, res) => {
    try {
      const { page, limit, offset } = pageParams(req.query);
	      const params = [];
	      const filters = [];
	      if (req.query.businessId) {
	        params.push(idParam(req.query.businessId, "businessId"));
	        filters.push(`bookkeeper_interventions.business_id = $${params.length}`);
	      }
	      addBusinessSegmentFilters(req, params, filters, "businesses");
	      const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
	      const result = await db.query(
	        `
	        SELECT
	          bookkeeper_interventions.*,
	          ${accountSegmentSql("businesses")} AS business_account_segment,
	          ${metricsExcludedSql("businesses")} AS business_excluded_from_metrics,
	          COUNT(*) OVER()::int AS total_count
	        FROM bookkeeper_interventions
	        LEFT JOIN businesses ON businesses.id = bookkeeper_interventions.business_id
	        ${where}
	        ORDER BY bookkeeper_interventions.created_at DESC
        LIMIT $${params.length + 1}
        OFFSET $${params.length + 2};
        `,
        [...params, limit, offset]
      );
      const items = result.rows.map(stripCount);
      res.json(listResponse(req, { page, limit, total: Number(result.rows[0]?.total_count || 0), items }));
    } catch (error) {
      sendError(res, error, "failed to read accounting interventions");
    }
  };
}

function accountingOpsConfidenceMonitorHandler(db) {
  return async (req, res) => {
    try {
      const params = [];
      const filters = [];
      addBusinessSegmentFilters(req, params, filters, "businesses");
      const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
      const result = await db.query(
        `
        SELECT
          accounting_review_items.confidence_band,
          COUNT(*)::int AS count,
          COALESCE(AVG(accounting_review_items.confidence_score), 0)::numeric AS average_confidence
        FROM accounting_review_items
        LEFT JOIN businesses ON businesses.id = accounting_review_items.business_id
        ${where}
        GROUP BY accounting_review_items.confidence_band
        ORDER BY accounting_review_items.confidence_band;
        `,
        params
      );
      res.json(objectResponse(req, { items: result.rows, confidence: result.rows }));
    } catch (error) {
      sendError(res, error, "failed to read confidence monitor");
    }
  };
}

function accountingOpsClarificationHandler(db) {
  return async (req, res) => {
    try {
      const reason = requireReason(req);
      const cached = getIdempotentResponse(req, "accounting_review.clarification");
      if (cached) return res.status(cached.status).json(cached.body);
      const reviewId = idParam(req.params.reviewId, "reviewId");
      const draftedQuestion = String(req.body.draftedQuestion || req.body.drafted_question || req.body.question || "").trim();
      const finalQuestion = String(req.body.finalQuestion || req.body.final_question || draftedQuestion).trim();
      if (!draftedQuestion) throw httpError(400, "draftedQuestion is required");
      const created = await db.transaction(async (client) => {
        const review = await client.query("SELECT * FROM accounting_review_items WHERE id = $1 AND COALESCE(routing_target, 'back_office') = 'back_office'", [reviewId]);
        if (!review.rows[0]) throw httpError(404, "accounting review not found");
        const row = review.rows[0];
        const request = await client.query(
          `
          INSERT INTO customer_clarification_requests (
            review_item_id,
            business_id,
            customer_user_id,
            drafted_question,
            final_question,
            sent_by_admin_id,
            status,
            sent_at
          )
          VALUES ($1,$2,$3,$4,$5,$6,'draft',NULL)
          RETURNING *;
          `,
          [reviewId, row.business_id, row.user_id || null, draftedQuestion, finalQuestion, req.admin.id]
        );
        await client.query("UPDATE accounting_review_items SET status = 'needs_customer_clarification', updated_at = NOW() WHERE id = $1", [reviewId]);
        const intervention = await createAccountingIntervention(client, req, row, "sent_customer_clarification", { draftedQuestion, finalQuestion, deliveryStatus: "not_configured" }, reason);
        await writeAdminAudit(client, req, "accounting_review.clarification", "accounting_review", reviewId, { afterValue: { request: request.rows[0], intervention }, businessId: row.business_id });
        return request.rows[0];
      });
      res.status(201).json(objectResponse(req, { clarification: created, deliveryStatus: "not_configured" }));
    } catch (error) {
      sendError(res, error, "failed to create clarification request");
    }
  };
}

function businessMemoryListHandler(db) {
  return async (req, res) => {
    try {
      const { page, limit, offset } = pageParams(req.query);
      const params = [];
      const filters = [];
      if (req.query.businessId) {
        params.push(idParam(req.query.businessId, "businessId"));
        filters.push(`business_id = $${params.length}`);
      }
      const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
      const result = await db.query(
        `
        SELECT *, COUNT(*) OVER()::int AS total_count
        FROM business_memory_rules
        ${where}
        ORDER BY created_at DESC
        LIMIT $${params.length + 1}
        OFFSET $${params.length + 2};
        `,
        [...params, limit, offset]
      );
      res.json({ page, limit, total: Number(result.rows[0]?.total_count || 0), items: result.rows.map(stripCount) });
    } catch (error) {
      sendError(res, error, "failed to read business memory");
    }
  };
}

function businessMemoryCreateHandler(db) {
  return async (req, res) => {
    try {
      const reason = requireReason(req);
      const businessId = idParam(req.body.businessId || req.body.business_id, "businessId");
      const ruleName = String(req.body.ruleName || req.body.rule_name || "").trim();
      const triggerType = String(req.body.triggerType || req.body.trigger_type || "").trim();
      const triggerValue = String(req.body.triggerValue || req.body.trigger_value || "").trim();
      if (!ruleName || !triggerType || !triggerValue) throw httpError(400, "ruleName, triggerType, and triggerValue are required");
      const created = await db.transaction(async (client) => {
        const result = await client.query(
          `
          INSERT INTO business_memory_rules (
            business_id,
            rule_name,
            trigger_type,
            trigger_value,
            accounting_treatment,
            created_from_review_item_id,
            created_by_admin_id,
            status
          )
          VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8)
          RETURNING *;
          `,
          [businessId, ruleName, triggerType, triggerValue, JSON.stringify(req.body.accountingTreatment || req.body.accounting_treatment || {}), req.body.reviewItemId || req.body.created_from_review_item_id || null, req.admin.id, req.body.status || "suggested"]
        );
        await writeAdminAudit(client, req, "business_memory.create", "business_memory_rule", result.rows[0].id, { afterValue: result.rows[0], businessId });
        return result.rows[0];
      });
      storeIdempotentResponse(req, "accounting_review.clarification", 201, created);
      res.status(201).json(created);
    } catch (error) {
      sendError(res, error, "failed to create business memory rule");
    }
  };
}

function businessMemoryUpdateHandler(db) {
  return async (req, res) => {
    try {
      requireReason(req);
      const ruleId = idParam(req.params.ruleId, "ruleId");
      const status = req.body.status ? String(req.body.status) : null;
      const updated = await db.transaction(async (client) => {
        const before = await client.query("SELECT * FROM business_memory_rules WHERE id = $1", [ruleId]);
        if (!before.rows[0]) throw httpError(404, "business memory rule not found");
        const result = await client.query(
          "UPDATE business_memory_rules SET status = COALESCE($2, status), accounting_treatment = COALESCE($3::jsonb, accounting_treatment), updated_at = NOW() WHERE id = $1 RETURNING *",
          [ruleId, status, req.body.accountingTreatment || req.body.accounting_treatment ? JSON.stringify(req.body.accountingTreatment || req.body.accounting_treatment) : null]
        );
        await writeAdminAudit(client, req, "business_memory.update", "business_memory_rule", ruleId, { beforeValue: before.rows[0], afterValue: result.rows[0], businessId: result.rows[0].business_id });
        return result.rows[0];
      });
      res.json(updated);
    } catch (error) {
      sendError(res, error, "failed to update business memory rule");
    }
  };
}

function industryPlaybookSuggestionsHandler(db) {
  return async (req, res) => {
    try {
      const { page, limit, offset } = pageParams(req.query);
      const params = [];
      const filters = [];
      if (req.query.industry) {
        params.push(String(req.query.industry));
        filters.push(`industry = $${params.length}`);
      }
      const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
      const result = await db.query(
        `
        SELECT *, COUNT(*) OVER()::int AS total_count
        FROM industry_playbook_suggestions
        ${where}
        ORDER BY created_at DESC
        LIMIT $${params.length + 1}
        OFFSET $${params.length + 2};
        `,
        [...params, limit, offset]
      );
      res.json({ page, limit, total: Number(result.rows[0]?.total_count || 0), items: result.rows.map(stripCount) });
    } catch (error) {
      sendError(res, error, "failed to read industry playbook suggestions");
    }
  };
}

function industryPlaybookSuggestionCreateHandler(db) {
  return async (req, res) => {
    try {
      const reason = requireReason(req);
      const industry = String(req.body.industry || "").trim();
      const suggestedRuleName = String(req.body.suggestedRuleName || req.body.suggested_rule_name || "").trim();
      if (!industry || !suggestedRuleName) throw httpError(400, "industry and suggestedRuleName are required");
      const created = await db.transaction(async (client) => {
        const result = await client.query(
          `
          INSERT INTO industry_playbook_suggestions (
            industry,
            suggested_rule_name,
            suggested_rule,
            created_from_review_item_id,
            suggested_by_admin_id,
            status
          )
          VALUES ($1,$2,$3::jsonb,$4,$5,'suggested')
          RETURNING *;
          `,
          [industry, suggestedRuleName, JSON.stringify(req.body.suggestedRule || req.body.suggested_rule || {}), req.body.reviewItemId || req.body.created_from_review_item_id || null, req.admin.id]
        );
        await writeAdminAudit(client, req, "industry_playbook.suggest", "industry_playbook_suggestion", result.rows[0].id, { afterValue: result.rows[0] });
        return result.rows[0];
      });
      res.status(201).json(created);
    } catch (error) {
      sendError(res, error, "failed to suggest industry playbook rule");
    }
  };
}

function accountingOpsDataQualityHandler(db) {
  return async (_req, res) => {
    try {
      const [stale, lowConfidence, pendingLead] = await Promise.all([
        db.query("SELECT COUNT(*)::int AS count FROM accounting_review_items WHERE status NOT IN ('posted','resolved','ignored') AND created_at < NOW() - INTERVAL '3 days'"),
        db.query("SELECT COUNT(*)::int AS count FROM accounting_review_items WHERE confidence_band = 'low'"),
        db.query("SELECT COUNT(*)::int AS count FROM accounting_review_items WHERE status = 'pending_lead_approval'"),
      ]);
      res.json({
        staleAssignedReviews: Number(stale.rows[0]?.count || 0),
        lowConfidenceItems: Number(lowConfidence.rows[0]?.count || 0),
        pendingLeadApproval: Number(pendingLead.rows[0]?.count || 0),
      });
    } catch (error) {
      sendError(res, error, "failed to read accounting ops data quality");
    }
  };
}

function internalAskKyakyaHandler(db) {
  return async (req, res) => {
    try {
      enforceInternalAskRateLimit(req);
      const reason = String(req.body.reason || "internal_ask_kyakya").trim();
      const message = String(req.body.message || req.body.question || "").trim();
      if (!message) throw httpError(400, "message is required");
      const created = await db.transaction(async (client) => {
        const reviewItemId = req.body.reviewItemId || req.body.review_item_id || req.body.contextReviewId || null;
        const businessId = req.body.businessId || req.body.business_id || null;
        const adminMessage = await client.query(
          `
          INSERT INTO internal_kyakya_chats (admin_id, review_item_id, business_id, message_role, message, context)
          VALUES ($1,$2,$3,'admin',$4,$5::jsonb)
          RETURNING *;
          `,
          [req.admin.id, reviewItemId, businessId, message, JSON.stringify(req.body.context || {})]
        );
        const assistantMessage = await client.query(
          `
          INSERT INTO internal_kyakya_chats (admin_id, review_item_id, business_id, message_role, message, context)
          VALUES ($1,$2,$3,'assistant',$4,$5::jsonb)
          RETURNING *;
          `,
          [req.admin.id, reviewItemId, businessId, "Internal Ask Kyakya is not configured yet. No accounting action was taken.", JSON.stringify({ aiServiceStatus: "not_configured" })]
        );
        await writeAdminAudit(client, req, "internal_ask_kyakya.message", "internal_kyakya_chat", adminMessage.rows[0].id, { afterValue: { adminMessage: adminMessage.rows[0], assistantMessage: assistantMessage.rows[0] }, businessId, reason });
        return { adminMessage: adminMessage.rows[0], assistantMessage: assistantMessage.rows[0] };
      });
      res.status(201).json(objectResponse(req, { ...created, aiServiceStatus: "not_configured" }));
    } catch (error) {
      sendError(res, error, "failed to run internal Ask Kyakya");
    }
  };
}

function reviewsHandler(db) {
  return async (req, res) => {
    try {
      const { page, limit, offset } = pageParams(req.query);
      const params = [];
      const filters = ["deleted_at IS NULL"];
      if (req.params.businessId || req.query.businessId) {
        params.push(idParam(req.params.businessId || req.query.businessId, "businessId"));
        filters.push(`business_id = $${params.length}`);
      }
      const status = enumValue(req.query.status, REVIEW_STATUSES, "status", "needs_review");
      if (status === "needs_review") filters.push("needs_followup = true");
      if (status === "reviewed") filters.push("needs_followup = false");
      const result = await db.query(
        `
        SELECT *, COUNT(*) OVER()::int AS total_count
        FROM transactions
        WHERE ${filters.join(" AND ")}
        ORDER BY created_at DESC
        LIMIT $${params.length + 1}
        OFFSET $${params.length + 2};
        `,
        [...params, limit, offset]
      );
      res.json({ page, limit, total: Number(result.rows[0]?.total_count || 0), items: result.rows.map(stripCount) });
    } catch (error) {
      sendError(res, error, "failed to read reviews");
    }
  };
}

function activityHandler(db) {
  return async (req, res) => {
    try {
      const { page, limit, offset } = pageParams(req.query);
      const params = [];
      const where = req.params.businessId ? "WHERE business_id = $1" : "";
      if (req.params.businessId) params.push(idParam(req.params.businessId, "businessId"));
      const result = await db.query(
        `
        SELECT *, COUNT(*) OVER()::int AS total_count
        FROM transactions
        ${where}
        ORDER BY created_at DESC
        LIMIT $${params.length + 1}
        OFFSET $${params.length + 2};
        `,
        [...params, limit, offset]
      );
      res.json({ page, limit, total: Number(result.rows[0]?.total_count || 0), items: result.rows.map(stripCount) });
    } catch (error) {
      sendError(res, error, "failed to read activity");
    }
  };
}

function auditHandler(db) {
  return async (req, res) => {
    try {
      const { page, limit, offset } = pageParams(req.query);
      const params = [];
      const where = req.params.businessId ? "WHERE business_id = $1" : "";
      if (req.params.businessId) params.push(idParam(req.params.businessId, "businessId"));
      const result = await db.query(
        `
        SELECT *, COUNT(*) OVER()::int AS total_count
        FROM admin_audit_logs
        ${where}
        ORDER BY created_at DESC
        LIMIT $${params.length + 1}
        OFFSET $${params.length + 2};
        `,
        [...params, limit, offset]
      );
      res.json({ page, limit, total: Number(result.rows[0]?.total_count || 0), items: result.rows.map(stripCount) });
    } catch (error) {
      sendError(res, error, "failed to read audit log");
    }
  };
}

function dataQualityHandler(db) {
  return async (req, res) => {
    try {
      res.json(await accounting.runDataQualityChecks(db, idParam(req.params.businessId, "businessId")));
    } catch (error) {
      sendError(res, error, "failed to read data quality");
    }
  };
}

async function createAccountingIntervention(client, req, review, interventionType, humanDecision, reason, extra = {}) {
  const result = await client.query(
    `
    INSERT INTO bookkeeper_interventions (
      review_item_id,
      business_id,
      admin_id,
      admin_role,
      intervention_type,
      kyakya_suggestion,
      human_decision,
      reason,
      training_outcome,
      posted_transaction_id,
      posted_journal_id,
      created_rule_id
    )
    VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8,$9,$10,$11,$12)
    RETURNING *;
    `,
    [
      review.id,
      review.business_id,
      req.admin.id,
      req.admin.role,
      interventionType,
      JSON.stringify({
        suggestedAccountingTreatment: review.suggested_accounting_treatment || {},
        suggestedJournalEntry: review.suggested_journal_entry || {},
        confidenceScore: review.confidence_score,
        confidenceBand: review.confidence_band,
      }),
      JSON.stringify(humanDecision || {}),
      reason,
      extra.trainingOutcome || null,
      extra.postedTransactionId || null,
      extra.postedJournalId || null,
      extra.createdRuleId || null,
    ]
  );
  return result.rows[0];
}

function interventionForStatus(status) {
  if (status === "escalated") return "escalated";
  if (status === "ignored") return "ignored";
  if (status === "pending_lead_approval") return "requested_lead_approval";
  if (status === "resolved") return "resolved_without_posting";
  return "changed_accounting_treatment";
}

function dataQualityListHandler(db) {
  return async (req, res) => {
    try {
      const { page, limit, offset } = pageParams(req.query);
      const filters = [];
      const params = [];
      if (req.query.businessId) {
        params.push(idParam(req.query.businessId, "businessId"));
        filters.push(`business_id = $${params.length}`);
      }
      if (req.query.status) {
        params.push(String(req.query.status));
        filters.push(`status = $${params.length}`);
      }
      if (req.query.severity) {
        params.push(String(req.query.severity));
        filters.push(`severity = $${params.length}`);
      }
      const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
      const result = await db.query(
        `
        SELECT *, COUNT(*) OVER()::int AS total_count
        FROM data_quality_issues
        ${where}
        ORDER BY detected_at DESC
        LIMIT $${params.length + 1}
        OFFSET $${params.length + 2};
        `,
        [...params, limit, offset]
      );
      res.json({ page, limit, total: Number(result.rows[0]?.total_count || 0), items: result.rows.map(stripCount) });
    } catch (error) {
      sendError(res, error, "failed to read data quality issues");
    }
  };
}

function subscriptionsHandler(db) {
  return async (req, res) => {
    try {
      const { page, limit, offset } = pageParams(req.query);
      const filters = [];
      const params = [];
      if (req.query.plan) {
        params.push(enumValue(req.query.plan, PLAN_KEYS, "plan"));
        filters.push(`subscriptions.plan = $${params.length}`);
      }
      if (req.query.status) {
        params.push(enumValue(req.query.status, SUBSCRIPTION_STATUSES, "status"));
        filters.push(`subscriptions.status = $${params.length}`);
      }
      if (req.query.search) {
        params.push(`%${String(req.query.search).toLowerCase()}%`);
        filters.push(`(LOWER(businesses.name) LIKE $${params.length} OR LOWER(users.email) LIKE $${params.length})`);
      }
      const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
      const result = await db.query(
        `
        SELECT
          subscriptions.*,
          businesses.name AS business_name,
          users.email AS owner_email,
          COUNT(*) OVER()::int AS total_count
        FROM subscriptions
        LEFT JOIN businesses ON businesses.id = subscriptions.business_id
        LEFT JOIN users ON users.id = businesses.user_id
        ${where}
        ORDER BY subscriptions.updated_at DESC NULLS LAST, subscriptions.business_id DESC
        LIMIT $${params.length + 1}
        OFFSET $${params.length + 2};
        `,
        [...params, limit, offset]
      );
      res.json({ page, limit, total: Number(result.rows[0]?.total_count || 0), items: result.rows.map(stripCount) });
    } catch (error) {
      sendError(res, error, "failed to read subscriptions");
    }
  };
}

function usageListHandler(db) {
  return async (req, res) => {
    try {
      const { page, limit, offset } = pageParams(req.query);
      const result = await db.query(
        `
        SELECT
          businesses.id AS business_id,
          businesses.name AS business_name,
          subscriptions.plan,
          subscriptions.status,
          COUNT(transactions.id)::int AS transactions,
          COALESCE(SUM(transactions.amount), 0)::numeric AS volume,
          COUNT(*) OVER()::int AS total_count
        FROM businesses
        LEFT JOIN subscriptions ON subscriptions.business_id = businesses.id
        LEFT JOIN transactions
          ON transactions.business_id = businesses.id
          AND transactions.deleted_at IS NULL
          AND transactions.created_at >= DATE_TRUNC('month', NOW())
        GROUP BY businesses.id, businesses.name, subscriptions.plan, subscriptions.status
        ORDER BY businesses.name ASC
        LIMIT $1
        OFFSET $2;
        `,
        [limit, offset]
      );
      const items = result.rows.map((row) => usagePayload(row.business_id, row.plan || "free", row.transactions, row.volume, {
        businessName: row.business_name,
        status: row.status || "inactive",
        total_count: row.total_count,
      }));
      res.json({ page, limit, total: Number(result.rows[0]?.total_count || 0), items: items.map(stripCount) });
    } catch (error) {
      sendError(res, error, "failed to read usage");
    }
  };
}

function uploadsHandler(db) {
  return async (req, res) => {
    try {
      const result = await db.query("SELECT * FROM uploads WHERE business_id = $1 ORDER BY created_at DESC LIMIT 200", [idParam(req.params.businessId, "businessId")]);
      res.json({ items: result.rows });
    } catch (error) {
      if (isMissingTable(error)) return res.json(notConfiguredResponse(req, "Upload parser storage is not configured yet."));
      sendError(res, error, "failed to read uploads");
    }
  };
}

function uploadDetailHandler(db) {
  return async (req, res) => {
    try {
      const result = await db.query("SELECT * FROM uploads WHERE id = $1 LIMIT 1", [idParam(req.params.uploadId, "uploadId")]);
      if (!result.rows[0]) throw httpError(404, "upload not found");
      res.json(result.rows[0]);
    } catch (error) {
      if (isMissingTable(error)) return res.json(notConfiguredResponse(req, "Upload parser storage is not configured yet."));
      sendError(res, error, "failed to read upload");
    }
  };
}

function demoAction(db, action) {
  return async (req, res) => {
    try {
      requireReason(req);
      const businessId = idParam(req.params.businessId, "businessId");
      await db.transaction(async (client) => writeAdminAudit(client, req, action, "business", req.params.businessId, { businessId }));
      res.json({ status: "queued", action, businessId });
    } catch (error) {
      sendError(res, error, `failed to run ${action}`);
    }
  };
}

function demoReseedHandler(db) {
  return async (req, res) => {
    try {
      const businessId = idParam(req.params.businessId, "businessId");
      await db.transaction(async (client) => {
        await writeAdminAudit(client, req, "demo.reseed.not_configured", "business", businessId, { businessId });
      }).catch((error) => isMissingTable(error) ? null : Promise.reject(error));
      res.json(notConfiguredResponse(req, "Demo reseed job is not configured yet."));
    } catch (error) {
      sendError(res, error, "failed to queue demo reseed");
    }
  };
}

async function getSubscription(db, businessId) {
  const result = await db.query("SELECT * FROM subscriptions WHERE business_id = $1", [businessId]);
  return result.rows[0] || { business_id: businessId, plan: "free", status: "inactive", billing_cycle: "monthly" };
}

async function getUsage(db, businessId) {
  const [subscription, usage] = await Promise.all([
    getSubscription(db, businessId),
    db.query("SELECT COUNT(*)::int AS transactions, COALESCE(SUM(amount), 0)::numeric AS volume FROM transactions WHERE business_id = $1 AND deleted_at IS NULL AND created_at >= DATE_TRUNC('month', NOW())", [businessId]),
  ]);
  return usagePayload(businessId, subscription.plan, usage.rows[0]?.transactions, usage.rows[0]?.volume, { status: subscription.status || "inactive" });
}

function usagePayload(businessId, plan, transactionCount, volumeAmount, extra = {}) {
  const limits = PLAN_LIMITS[plan] || PLAN_LIMITS.free;
  const transactions = Number(transactionCount || 0);
  const volume = Number(volumeAmount || 0);
  const currency = extra.currency || "USD";
  return {
    businessId,
    plan,
    planKey: plan,
    planDisplayName: planDisplayName(plan),
    usage: { transactions, volume, askKyakya: null, uploads: null, reportGeneration: null },
    limits,
    transactionCount: transactions,
    transactionLimit: limits.max_transactions,
    transactionVolumeCents: toCents(volume),
    transactionVolumeLimitCents: limits.max_volume == null ? null : toCents(limits.max_volume),
    askKyakyaUsageCount: null,
    uploadCount: null,
    currency,
    usagePercentage: {
      transactions: limits.max_transactions ? transactions / limits.max_transactions : null,
      volume: limits.max_volume ? volume / limits.max_volume : null,
    },
    overLimit: Boolean((limits.max_transactions && transactions > limits.max_transactions) || (limits.max_volume && volume > limits.max_volume)),
    billingProviderSync: {
      provider: "stripe",
      status: "not_configured",
      message: "Stripe webhook ingestion is not configured.",
    },
    ...extra,
  };
}

async function readTable(db, res, table) {
  try {
    const result = await db.query(`SELECT * FROM ${table} ORDER BY id DESC LIMIT 200`);
    res.json({ items: result.rows });
  } catch (error) {
    sendError(res, error, `failed to read ${table}`);
  }
}

function uploadsListHandler(db) {
  return async (req, res) => {
    try {
      const { page, limit, offset } = pageParams(req.query);
      const result = await db.query("SELECT *, COUNT(*) OVER()::int AS total_count FROM uploads ORDER BY created_at DESC LIMIT $1 OFFSET $2", [limit, offset]);
      res.json(listResponse(req, { page, limit, total: Number(result.rows[0]?.total_count || 0), items: result.rows.map(stripCount) }));
    } catch (error) {
      if (isMissingTable(error)) return res.json(notConfiguredResponse(req, "Upload parser storage is not configured yet."));
      sendError(res, error, "failed to read uploads");
    }
  };
}

function isMissingTable(error) {
  return error?.code === "42P01" || /relation .* does not exist/i.test(String(error?.message || ""));
}

function publicAdmin(row) {
  return { id: row.id, email: row.email, name: row.name, role: row.role, status: row.status };
}

function stripCount(row) {
  const { total_count, ...rest } = row;
  return rest;
}

function transactionSummary(row) {
  const amount = Number(row.amount || 0);
  return {
    id: row.id,
    date: row.created_at,
    amount,
    amountCents: toCents(amount),
    currency: row.currency || "USD",
    direction: ["income", "customer_deposit", "owner_contribution", "loan"].includes(row.intent) ? "in" : "out",
    description: row.description || row.raw_message,
    counterparty: row.party,
    category: row.category,
    sourceType: row.source,
    reviewStatus: row.needs_followup ? "needs_review" : "reviewed",
    ledgerStatus: row.ledger_status,
    createdFrom: row.intent,
    createdAt: row.created_at,
    total_count: row.total_count,
  };
}

function statementImpact(rows) {
  return rows.map((row) => ({
    account: row.account_name,
    statement: ["asset", "liability", "equity"].includes(row.account_type) ? "balance_sheet" : "profit_loss",
    debit: Number(row.debit || 0),
    debitCents: toCents(row.debit || 0),
    credit: Number(row.credit || 0),
    creditCents: toCents(row.credit || 0),
  }));
}

function ledgerEntryPayload(row = {}) {
  return {
    ...row,
    id: row.id == null ? row.id : String(row.id),
    transactionId: row.transaction_id == null ? null : String(row.transaction_id),
    accountId: row.account_id == null ? null : String(row.account_id),
    accountName: row.account_name || row.account || null,
    accountType: row.account_type || null,
    debit: Number(row.debit || 0),
    debitCents: toCents(row.debit || 0),
    credit: Number(row.credit || 0),
    creditCents: toCents(row.credit || 0),
    currency: row.currency || "USD",
    memo: row.memo || row.description || null,
    reconciled: row.reconciled ?? null,
  };
}

function journalPayload(row = {}) {
  const amount = Number(row.amount || 0);
  return {
    ...row,
    id: row.id == null ? row.id : String(row.id),
    businessId: row.business_id == null ? null : String(row.business_id),
    amount,
    amountCents: toCents(amount),
    currency: row.currency || "USD",
    memo: row.description || row.raw_message || null,
    date: row.created_at || row.date || null,
  };
}

module.exports = { createApp };
