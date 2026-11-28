import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Pool } from "pg";
import { migrate } from "./migrate.ts";

// Each Node test process owns its database. Schemas cannot isolate PostgreSQL's
// database-wide advisory locks, including migrations, dispatch and admission.
if (
  process.env.LUX_TEST_DATABASE_NAMESPACE &&
  process.argv[1]?.endsWith(".test.ts")
) {
  const namespace = process.env.LUX_TEST_DATABASE_NAMESPACE;
  assert.match(namespace, /^lux_test_ci_[a-f0-9]{16}_$/);
  const source = new URL(process.env.LUX_TEST_DATABASE_URL);
  assert.match(source.pathname, /^\/lux_test_[a-z0-9_]+$/);
  const name =
    namespace +
    createHash("sha256").update(process.argv[1]).digest("hex").slice(0, 16);
  const admin = new Pool({ connectionString: source.toString(), max: 1 });
  try {
    await admin.query(`CREATE DATABASE ${name}`);
  } finally {
    await admin.end();
  }
  source.pathname = `/${name}`;
  source.searchParams.delete("options");
  process.env.LUX_TEST_DATABASE_URL = source.toString();
  process.env.DATABASE_URL = source.toString();
  const pool = new Pool({ connectionString: source.toString(), max: 1 });
  try {
    await migrate(pool);
  } finally {
    await pool.end();
  }
}
