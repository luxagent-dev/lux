import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SCHEMA_VERSION } from "./schema.ts";
import type { PoolClient } from "pg";
import { log } from "./operational-logs.ts";

// Where point-in-time recovery returns the database to its state just before
// this batch: the write-ahead log position and the time it was read.
export type MigrationRestorePoint = { lsn: string; capturedAt: string };
export type MigrationResult = {
  applied: number[];
  restorePoint?: MigrationRestorePoint;
};

export async function applyDatabaseMigrations(
  connection: PoolClient,
  directory: string | URL,
): Promise<MigrationResult> {
  const root = directory instanceof URL ? fileURLToPath(directory) : directory;
  const files = (await readdir(root))
    .filter((file) => /^\d+_.*\.sql$/.test(file))
    .sort();
  const versions = files.map((file) => Number(file.split("_", 1)[0]));
  if (
    versions.length !== SCHEMA_VERSION ||
    versions.some((version, index) => version !== index + 1)
  )
    throw new Error(
      `Expected migrations 1 through ${SCHEMA_VERSION}; found ${versions.join(", ") || "none"}.`,
    );
  const scripts = await Promise.all(
    files.map(async (file) => {
      const sql = await readFile(join(root, file), "utf8");
      const wrapped = sql.match(/^\s*BEGIN;\s*([\s\S]*?)\s*COMMIT;\s*$/i);
      if (!wrapped)
        throw new Error(
          `Migration ${file} must use a BEGIN/COMMIT transaction wrapper.`,
        );
      // The runner owns one transaction and its lock for the entire pending batch.
      return wrapped[1]!;
    }),
  );
  await connection.query("BEGIN");
  try {
    await connection.query("SET LOCAL lock_timeout='5s'");
    await connection.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0))",
    );
    const exists = (
      await connection.query("SELECT to_regclass('lux_migrations') AS ledger")
    ).rows[0]?.ledger;
    const applied = new Set<number>(
      exists
        ? (
            await connection.query("SELECT version FROM lux_migrations")
          ).rows.map((row) => Number(row.version))
        : [],
    );
    const pending = versions.filter((version) => !applied.has(version));
    let restorePoint: MigrationRestorePoint | undefined;
    if (pending.length) {
      // Read after taking the lock and before any change, so no other runner
      // can write schema changes between this point and this batch.
      const row = (
        await connection.query(
          "SELECT pg_current_wal_lsn()::text AS lsn, clock_timestamp() AS captured_at",
        )
      ).rows[0];
      restorePoint = {
        lsn: row.lsn,
        capturedAt: new Date(row.captured_at).toISOString(),
      };
      log.info("database.migration.restore_point", {
        ...restorePoint,
        pending,
      });
    }
    for (let index = 0; index < files.length; index++) {
      if (!applied.has(versions[index]!))
        await connection.query(scripts[index]!);
    }
    const saved = new Set<number>(
      (await connection.query("SELECT version FROM lux_migrations")).rows.map(
        (row) => Number(row.version),
      ),
    );
    if (versions.some((version) => !saved.has(version)))
      throw new Error("Database migration failed.");
    await connection.query("COMMIT");
    return restorePoint
      ? { applied: pending, restorePoint }
      : { applied: pending };
  } catch (error) {
    try {
      await connection.query("ROLLBACK");
    } catch {
      /* Preserve the migration failure on disconnect. */
    }
    throw error;
  }
}
