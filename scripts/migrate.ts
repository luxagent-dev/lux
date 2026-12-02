import { pathToFileURL } from "node:url";
import type { Pool } from "pg";
import { migrationDatabase } from "../src/postgres.ts";
import { applyDatabaseMigrations } from "../src/database-migrations.ts";
import { withDatabaseClient } from "../src/database-client.ts";
export async function migrate(pool: Pool) {
  return withDatabaseClient(pool, (client) =>
    applyDatabaseMigrations(client, new URL("../migrations/", import.meta.url)),
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const pool = migrationDatabase();
  try {
    await migrate(pool);
  } finally {
    await pool.end();
  }
}
