const jwt = require("jsonwebtoken");
const { config } = require("../config");
const { hasPermission } = require("../services/permissions");

function authError(res, status, message) {
  const code = status === 401 ? "UNAUTHORIZED" : status === 403 ? "FORBIDDEN" : "SERVER_ERROR";
  return res.status(status).json({
    error: { code, message, details: {} },
    meta: { requestId: res.req?.requestId },
  });
}

async function requireAdminAuth(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : null;
  if (!token) return authError(res, 401, "admin auth required");

  try {
    const payload = jwt.verify(token, config.adminJwtSecret);
    if (!payload || payload.kind !== "admin" || !payload.adminId) {
      return authError(res, 403, "admin token required");
    }
    const db = req.app?.locals?.db;
    if (!db) return authError(res, 500, "admin db unavailable");
    const result = await db.query(
      `
      SELECT id, email, name, role, status
      FROM admin_users
      WHERE id = $1
        AND status = 'active'
      LIMIT 1;
      `,
      [Number(payload.adminId)]
    );
    const adminUser = result.rows[0];
    if (!adminUser) return authError(res, 403, "admin account inactive");
    req.admin = {
      id: Number(adminUser.id),
      email: adminUser.email,
      role: adminUser.role,
      name: adminUser.name || null,
    };
    return next();
  } catch {
    return authError(res, 401, "invalid admin token");
  }
}

function requireAdminRole(...roles) {
  return (req, res, next) => {
    if (!req.admin) return authError(res, 401, "admin auth required");
    if (!roles.includes(req.admin.role) && req.admin.role !== "super_admin") {
      return authError(res, 403, "admin role not permitted");
    }
    return next();
  };
}

function requirePermission(permission) {
  return (req, res, next) => {
    if (!req.admin) return authError(res, 401, "admin auth required");
    if (!hasPermission(req.admin.role, permission)) {
      return authError(res, 403, "admin permission not permitted");
    }
    return next();
  };
}

module.exports = { requireAdminAuth, requireAdminRole, requirePermission };
