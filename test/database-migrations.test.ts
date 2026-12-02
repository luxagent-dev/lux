// Failures: current installs replay old DDL and block readers; simultaneous
// runners apply a migration twice; a failed batch leaves partial schema or an
// aborted client; a malformed SQL wrapper commits the coordinator lock early.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import { performanceDatabase } from "./performance-database.ts";
import { migrate } from "../scripts/migrate.ts";
import { applyDatabaseMigrations } from "../src/database-migrations.ts";
import { SCHEMA_VERSION } from "../src/schema.ts";

test(
  "current migrations avoid application locks and pending batches apply once",
  { timeout: 30000 },
  async () => {
    const db = await performanceDatabase();
    const root = await mkdtemp(join(tmpdir(), "lux-migrations-"));
    const schema = `migration_${randomUUID().replaceAll("-", "")}`;
    const current = new Pool({
      connectionString: db.url,
      max: 1,
      statement_timeout: 800,
    });
    const pendingUrl = new URL(db.url);
    pendingUrl.searchParams.set("options", `-c search_path=${schema}`);
    const pending = new Pool({
      connectionString: pendingUrl.toString(),
      max: 2,
    });
    const results: object[] = [];
    try {
      const reader = await db.pool.connect();
      try {
        await reader.query("BEGIN");
        await reader.query("SELECT * FROM lux_jobs LIMIT 0");
        const began = performance.now();
        await migrate(current);
        const elapsedMs = performance.now() - began;
        assert(
          elapsedMs < 750,
          "Current schema must not wait for an application reader",
        );
        results.push({ currentSchema: true, elapsedMs });
      } finally {
        await reader.query("ROLLBACK");
        reader.release();
      }

      await db.pool.query(`CREATE SCHEMA ${schema}`);
      await cp(new URL("../migrations/", import.meta.url), root, {
        recursive: true,
      });
      const { readdir } = await import("node:fs/promises");
      const last = (await readdir(root))
        .filter((f) => f.endsWith(".sql"))
        .sort()
        .at(-1)!;
      const sql = await readFile(join(root, last), "utf8");
      const changed = sql.replace(
        /COMMIT;\s*$/,
        "CREATE TABLE migration_once AS SELECT 1 AS applications; COMMIT;",
      );
      await writeFile(join(root, last), changed);
      const clients = await Promise.all([pending.connect(), pending.connect()]);
      try {
        await Promise.all(
          clients.map((client) => applyDatabaseMigrations(client, root)),
        );
      } finally {
        for (const client of clients) client.release();
      }
      assert.equal(
        (await pending.query("SELECT applications FROM migration_once")).rows[0]
          .applications,
        1,
      );
      assert.equal(
        (await pending.query("SELECT count(*)::int n FROM lux_migrations"))
          .rows[0].n,
        SCHEMA_VERSION,
      );
      results.push({
        concurrentRunners: 2,
        applications: 1,
        versions: SCHEMA_VERSION,
      });

      await db.pool.query(`DROP SCHEMA ${schema} CASCADE`);
      await db.pool.query(`CREATE SCHEMA ${schema}`);
      await writeFile(
        join(root, last),
        sql.replace(
          /COMMIT;\s*$/,
          "SELECT * FROM missing_migration_fixture; COMMIT;",
        ),
      );
      const client = await pending.connect();
      try {
        await assert.rejects(
          applyDatabaseMigrations(client, root),
          /missing_migration_fixture/,
        );
        assert.equal(
          (await client.query("SELECT to_regclass('lux_migrations') AS ledger"))
            .rows[0].ledger,
          null,
        );
        await writeFile(join(root, last), sql);
        await applyDatabaseMigrations(client, root);
        assert.equal(
          (await client.query("SELECT count(*)::int n FROM lux_migrations"))
            .rows[0].n,
          SCHEMA_VERSION,
        );
        await writeFile(join(root, last), sql.replace(/COMMIT;\s*$/, ""));
        await assert.rejects(
          applyDatabaseMigrations(client, root),
          /transaction|BEGIN|COMMIT/i,
        );
      } finally {
        client.release();
      }
      results.push({
        failedBatchRolledBack: true,
        sameConnectionRecovered: true,
        malformedWrapperRejected: true,
      });
      await mkdir("test-results", { recursive: true });
      await writeFile(
        "test-results/database-migrations.json",
        JSON.stringify(
          { command: "node --test test/database-migrations.test.ts", results },
          null,
          2,
        ),
      );
    } finally {
      await current.end();
      await pending.end();
      await db.pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
