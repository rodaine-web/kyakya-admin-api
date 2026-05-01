require("dotenv").config();

const bcrypt = require("bcrypt");
const { Pool } = require("pg");

const ROLES = new Set([
  "super_admin",
  "founder_admin",
  "accounting_lead",
  "bookkeeper",
  "support_admin",
  "billing_admin",
  "engineering_admin",
  "qa_admin",
  "read_only_admin",
]);

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  const email = String(process.env.ADMIN_BOOTSTRAP_EMAIL || "").trim().toLowerCase();
  const password = String(process.env.ADMIN_BOOTSTRAP_PASSWORD || "");
  const name = String(process.env.ADMIN_BOOTSTRAP_NAME || "Kyakya Admin").trim();
  const role = String(process.env.ADMIN_BOOTSTRAP_ROLE || "super_admin").trim();

  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  if (!email) throw new Error("ADMIN_BOOTSTRAP_EMAIL is required");
  if (password.length < 12) throw new Error("ADMIN_BOOTSTRAP_PASSWORD must be at least 12 characters");
  if (!ROLES.has(role)) throw new Error(`ADMIN_BOOTSTRAP_ROLE must be one of: ${Array.from(ROLES).join(", ")}`);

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
    console.log(`bootstrapped admin ${result.rows[0].email} (${result.rows[0].role})`);
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((error) => {
  console.error(error.message || error);
  process.exitCode = 1;
});
