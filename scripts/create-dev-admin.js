require("dotenv").config();

const bcrypt = require("bcrypt");
const { Pool } = require("pg");
const { ROLES } = require("../src/services/permissions");

async function main() {
  const nodeEnv = process.env.NODE_ENV || "development";
  if (!["development", "test"].includes(nodeEnv)) {
    throw new Error("admin:create-dev only runs when NODE_ENV is development or test");
  }

  const databaseUrl = process.env.DATABASE_URL;
  const email = String(process.env.DEV_ADMIN_EMAIL || "").trim().toLowerCase();
  const password = String(process.env.DEV_ADMIN_PASSWORD || "");
  const name = String(process.env.DEV_ADMIN_NAME || "Local Dev Admin").trim();
  const role = String(process.env.DEV_ADMIN_ROLE || "super_admin").trim();

  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  if (!email) throw new Error("DEV_ADMIN_EMAIL is required");
  if (password.length < 12) throw new Error("DEV_ADMIN_PASSWORD must be at least 12 characters");
  if (!ROLES.includes(role)) throw new Error(`DEV_ADMIN_ROLE must be one of: ${ROLES.join(", ")}`);

  const pool = new Pool({ connectionString: databaseUrl });
  const client = await pool.connect();
  try {
    const passwordHash = await bcrypt.hash(password, 12);
    const result = await client.query(
      `
      INSERT INTO admin_users (email, password_hash, name, role, status, created_at, updated_at)
      VALUES ($1, $2, $3, $4, 'active', NOW(), NOW())
      ON CONFLICT (email)
      DO UPDATE SET
        password_hash = EXCLUDED.password_hash,
        name = EXCLUDED.name,
        role = EXCLUDED.role,
        status = 'active',
        updated_at = NOW()
      RETURNING id, email, name, role, status;
      `,
      [email, passwordHash, name, role]
    );
    const admin = result.rows[0];
    console.log(`created dev admin ${admin.email} (${admin.role})`);
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((error) => {
  console.error(error.message || error);
  process.exitCode = 1;
});
