require("dotenv").config();

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function adminSecret() {
  const value = required("ADMIN_JWT_SECRET");
  if (process.env.NODE_ENV === "production" && value.length < 32) {
    throw new Error("ADMIN_JWT_SECRET must be at least 32 characters in production");
  }
  return value;
}

function corsOrigin() {
  const value = process.env.CORS_ORIGIN;
  if (process.env.NODE_ENV === "production" && !value) {
    throw new Error("CORS_ORIGIN is required in production");
  }
  return value || "http://localhost:5173,http://localhost:8080,http://localhost:3000";
}

const config = {
  databaseUrl: required("DATABASE_URL"),
  adminJwtSecret: adminSecret(),
  corsOrigin: corsOrigin(),
  kyakyaMvpAdminBearerToken: process.env.KYAKYA_MVP_ADMIN_BEARER_TOKEN || "",
  kyakyaMvpApiBaseUrl: process.env.KYAKYA_MVP_API_BASE_URL || "",
  nodeEnv: process.env.NODE_ENV || "development",
  port: Number(process.env.PORT || 4000),
};

module.exports = { config };
