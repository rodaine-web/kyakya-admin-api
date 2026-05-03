function intParam(value, fallback, { min = 1, max = 250 } = {}) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function pageParams(query = {}) {
  const page = intParam(query.page, 1, { min: 1, max: 100000 });
  const limit = intParam(query.limit, 25, { min: 1, max: 250 });
  return { page, limit, offset: (page - 1) * limit };
}

function sendError(res, error, fallback = "request failed") {
  const status = error.statusCode || error.status || 500;
  const requestId = res.req?.requestId;
  const code = error.publicCode || error.apiCode || (typeof error.code === "string" && /^[A-Z_]+$/.test(error.code) ? error.code : null) || (status === 401
    ? "UNAUTHORIZED"
    : status === 403
      ? "FORBIDDEN"
      : status === 404
        ? "NOT_FOUND"
        : status === 400
          ? "BAD_REQUEST"
          : status === 409
            ? "CONFLICT"
            : "SERVER_ERROR");
  if (status >= 500) {
    console.error(fallback, error.message || error);
    return res.status(status).json({
      error: { code, message: fallback, details: {} },
      meta: { requestId },
    });
  }
  return res.status(status).json({
    error: { code, message: error.userMessage || error.message || fallback, details: {} },
    meta: { requestId },
  });
}

function httpError(statusCode, message, code = null) {
  const error = new Error(message);
  error.statusCode = statusCode;
  if (code) error.publicCode = code;
  return error;
}

function requireReason(req) {
  const reason = String(req.body?.reason || "").trim();
  if (!reason) {
    throw httpError(400, "reason is required", "REASON_REQUIRED");
  }
  return reason;
}

function idParam(value, name = "id") {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw httpError(400, `${name} must be a positive integer`);
  return id;
}

function optionalNumber(value, name) {
  if (value == null || value === "") return null;
  const number = Number(value);
  if (!Number.isFinite(number)) throw httpError(400, `${name} must be a number`);
  return number;
}

function enumValue(value, allowed, name, fallback = null) {
  if (value == null || value === "") return fallback;
  const normalized = String(value);
  if (!allowed.includes(normalized)) throw httpError(400, `${name} must be one of: ${allowed.join(", ")}`);
  return normalized;
}

function sortClause(query = {}, allowed = {}, fallbackKey = "created_at", fallbackDirection = "DESC") {
  const key = query.sortBy && allowed[query.sortBy] ? query.sortBy : fallbackKey;
  const direction = String(query.sortDirection || fallbackDirection).toLowerCase() === "asc" ? "ASC" : "DESC";
  const column = allowed[key] || allowed[fallbackKey];
  return `${column} ${direction}`;
}

module.exports = { intParam, pageParams, sendError, requireReason, httpError, idParam, optionalNumber, enumValue, sortClause };
