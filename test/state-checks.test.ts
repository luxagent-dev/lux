// Failures: a typo in a state name is saved and cleanup never matches it; the
// check rejects a state the app writes and breaks runs; an old row with an
// unexpected state blocks the release migration.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { performanceDatabase } from "./performance-database.ts";
import { migrate } from "../scripts/migrate.ts";

const written = {
  lux_calls: ["started", "done"],
  lux_rpc: ["started", "done", "rejected"],
  lux_commands: ["pending", "sending", "started", "done", "uncertain"],
};
type Insert = (state: string) => [string, unknown[]];
const insert: Record<keyof typeof written, Insert> = {
  lux_calls: (state) => [
    "INSERT INTO lux_calls VALUES($1,$2,'explore',$3,$4,NULL)",
    ["owner", randomUUID(), randomUUID(), state],
  ],
  lux_rpc: (state) => [
    "INSERT INTO lux_rpc VALUES($1,$2,$3,NULL)",
    [randomUUID(), randomUUID(), state],
  ],
  lux_commands: (state) => [
    "INSERT INTO lux_commands(id,owner,run_id,command,state) VALUES($1,'owner',$2,'message',$3)",
    [randomUUID(), randomUUID(), state],
  ],
};

test(
  "state columns accept the states Lux writes and reject others",
  { timeout: 30000 },
  async () => {
    const db = await performanceDatabase();
    try {
      for (const [table, states] of Object.entries(written)) {
        const row = insert[table as keyof typeof written];
        for (const state of states) {
          const [sql, values] = row(state);
          await db.pool.query(sql, values);
        }
        const [sql, values] = row("finished");
        await assert.rejects(
          db.pool.query(sql, values),
          (error: { code?: string }) => error.code === "23514",
          `${table} must reject an unknown state`,
        );
      }

      // An older row with an unexpected state must not block the release.
      await db.pool.query(`
        ALTER TABLE lux_calls DROP CONSTRAINT lux_calls_state_check;
        ALTER TABLE lux_rpc DROP CONSTRAINT lux_rpc_state_check;
        ALTER TABLE lux_commands DROP CONSTRAINT lux_commands_state_check;
        DELETE FROM lux_migrations WHERE version=46;`);
      const [sql, values] = insert.lux_commands("legacy");
      await db.pool.query(sql, values);
      assert.deepEqual((await migrate(db.pool)).applied, [46]);
      const [again, more] = insert.lux_commands("legacy");
      await assert.rejects(
        db.pool.query(again, more),
        (error: { code?: string }) => error.code === "23514",
      );
    } finally {
      await db.close();
    }
  },
);
