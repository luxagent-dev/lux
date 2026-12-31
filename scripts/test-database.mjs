import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Pool } from "pg";

// A pool keeps an unused connection open for 10 seconds, and a test file that
// leaves its pool open would wait for that before it ends. A connection in use
// still holds the file open.
const pools = new Set();
const open = new Map();
const connect = Reflect.get(Pool.prototype, "connect");
Pool.prototype.connect = function (...args) {
  this.options.allowExitOnIdle = true;
  if (!pools.has(this)) {
    pools.add(this);
    this.on("connect", (client) => open.set(client, Promise.withResolvers()));
    this.on("remove", (client) => {
      open.get(client)?.resolve();
      open.delete(client);
    });
  }
  return Reflect.apply(connect, this, args);
};
/** Closes the pools that a finished file left open, before its database goes. */
export async function closePools() {
  await Promise.all([...pools].map((pool) => pool.ending || pool.end()));
  // A pool has ended before its connections have closed. Dropping the database
  // then breaks them off, which fails the file.
  for (const client of open.keys()) client.ref();
  await Promise.all([...open.values()].map((closed) => closed.promise));
}

// Each Node test process owns its database. Schemas cannot isolate PostgreSQL's
// database-wide advisory locks, including migrations, dispatch and admission.
if (
  process.env.LUX_TEST_DATABASE_NAMESPACE &&
  JSON.parse(process.env.LUX_TEST_DATABASE_FILES || "[]").includes(
    process.argv[1],
  )
) {
  const namespace = process.env.LUX_TEST_DATABASE_NAMESPACE;
  assert.match(namespace, /^lux_test_ci_[a-f0-9]{16}_$/);
  const source = new URL(process.env.LUX_TEST_DATABASE_URL);
  assert.match(source.pathname, /^\/lux_test_[a-z0-9_]+$/);
  const name =
    namespace +
    createHash("sha256").update(process.argv[1]).digest("hex").slice(0, 16);
  const controlURL = source.toString();
  const admin = new Pool({ connectionString: controlURL, max: 1 });
  try {
    await admin.query(`CREATE DATABASE ${name}`);
  } finally {
    await admin.end();
  }
  source.pathname = `/${name}`;
  source.searchParams.delete("options");
  process.env.LUX_TEST_DATABASE_URL = source.toString();
  process.env.DATABASE_URL = source.toString();
  delete process.env.LUX_RUNTIME_DATABASE_URL;
  delete process.env.LUX_MIGRATION_DATABASE_URL;
  // Fixtures initialize their own schemas; do not replay migrations here.
  // Release a completed file's database before its process exits. The parent
  // still removes the namespace after a forced exit or interrupted suite.
  process.once("beforeExit", () => {
    void (async () => {
      await closePools();
      const cleanup = new Pool({ connectionString: controlURL, max: 1 });
      try {
        await cleanup.query(`DROP DATABASE ${name} WITH (FORCE)`);
      } finally {
        await cleanup.end();
      }
    })().catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
  });
}
