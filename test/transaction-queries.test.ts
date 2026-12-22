// Failures: reads started together in one transaction overlap on its single
// connection, which pg reports as an error now and refuses in its next major
// version; waiting changes the order of statements; one failed statement
// blocks the ones after it, or lets part of the transaction commit.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { projectSchema } from "../src/domain.ts";

test("statements started together in a transaction take turns", async () => {
  const db = await performanceDatabase();
  process.env.DATABASE_URL = db.url;
  const pool = database();
  const store = new PostgresStore(`clerk:user_${randomUUID()}`, pool);
  const warnings: string[] = [];
  const warned = (warning: Error) => warnings.push(warning.message);
  process.on("warning", warned);
  try {
    const rows = await store.transaction(async () => {
      await store.query("CREATE TEMP TABLE turns(n int, at serial)");
      await Promise.all(
        Array.from({ length: 20 }, (_, n) =>
          store.query("INSERT INTO turns(n) VALUES($1)", [n]),
        ),
      );
      return (await store.query("SELECT n FROM turns ORDER BY at")).rows;
    });
    assert.deepEqual(
      rows.map((row) => row.n),
      Array.from({ length: 20 }, (_, n) => n),
    );

    const project = projectSchema.parse({
      name: "Rolled back",
      origin: "https://turns.test",
    });
    await assert.rejects(
      store.transaction(async () => {
        await store.insert("project", project);
        await Promise.all([
          store.query("SELECT 1/0"),
          store.query("SELECT 1"),
          store.query("SELECT 2"),
        ]);
      }),
      /division by zero/,
    );
    assert.equal((await store.list("project")).length, 0);
    await store.insert("project", project);
    assert.equal((await store.list("project")).length, 1);

    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(warnings, []);
  } finally {
    process.off("warning", warned);
    await pool.end();
    await db.close();
  }
});
