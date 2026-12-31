// Failures: each minute's check of a run spends most of its database work on
// notes about the check itself; a check no longer notes when it started or
// succeeded, so the oldest run is not checked first; the notes change the
// workspace revision or the run's updated time; a failed check looks
// successful; a missing run, a run that Lux does not host, or one whose data is
// being deleted is checked anyway; a finished run does not free its slot.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { reconcileVanillaRun } from "../src/vanilla.ts";
import type { AgentsAPI } from "../src/provider.ts";
import { useAfterResponse } from "../src/after-response.ts";

test(
  "checking a run writes its notes without extra statements",
  { timeout: 120000 },
  async (t) => {
    const db = await performanceDatabase();
    process.env.DATABASE_URL = db.url;
    process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    const pool = database();
    const personal = new PostgresStore(`clerk:user_${randomUUID()}`, pool);
    const updatedAt = "2026-01-01T00:00:00.000Z";
    const save = async (
      data: Record<string, unknown> = {},
      { owner }: PostgresStore = personal,
    ) => {
      const id = randomUUID();
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
        [
          owner,
          id,
          {
            id,
            execution: "openai_hosted",
            state: "paused",
            phase: "explore",
            createdAt: updatedAt,
            updatedAt,
            deadline: Date.now() + 600000,
            budgetPause: {
              expiresAt: new Date(Date.now() + 600000).toISOString(),
            },
            snapshot: { project: {}, agent: {} },
            ...data,
          },
        ],
      );
      return id;
    };
    const api = {} as AgentsAPI;
    let statements: string[] = [];
    const query = pool.query.bind(pool);
    t.mock.method(pool, "query", (...args: Parameters<typeof query>) => {
      statements.push(String(args[0]));
      return query(...args);
    });
    // pool.query connects with a callback; a transaction waits for a promise.
    const connect = pool.connect.bind(pool) as (...args: unknown[]) => unknown;
    t.mock.method(pool, "connect", (...args: unknown[]) => {
      if (!args.length) statements.push("transaction");
      return connect(...args);
    });
    try {
      const paused = await save();
      const revision = async () =>
        (
          await query("SELECT * FROM lux_state_revisions WHERE owner=$1", [
            personal.owner,
          ])
        ).rows;
      const before = await revision();
      const started = Date.now();
      statements = [];
      await reconcileVanillaRun(personal, paused, api);
      assert.equal(
        statements.length,
        2,
        `a check that changes nothing took:\n${statements.join("\n")}`,
      );
      const run = await personal.get("run", paused);
      assert(run.vanillaCheckedAt! >= started);
      assert(Date.parse(run.nativeLastReconciledAt!) >= started);
      assert.equal(run.updatedAt, updatedAt);
      assert.deepEqual(await revision(), before);

      // Work after the response offers the free slot to a waiting start.
      let offers = 0;
      useAfterResponse(() => void offers++);
      await reconcileVanillaRun(personal, paused, api);
      assert.equal(offers, 0);
      const stopped = await save({ state: "stopping" });
      await reconcileVanillaRun(personal, stopped, api);
      assert.equal((await personal.get("run", stopped)).state, "stopped");
      assert.equal(offers, 1);
      useAfterResponse(undefined);

      const broken = await save({ state: "running", sessionId: "session" });
      const unavailable = {
        retrieve: () => Promise.reject(new Error("Provider unavailable.")),
      } as unknown as AgentsAPI;
      await assert.rejects(
        reconcileVanillaRun(personal, broken, unavailable),
        /Provider unavailable/,
      );
      const failed = await personal.get("run", broken);
      assert.equal(failed.nativeReconciliationFailures, 1);
      assert.equal(failed.nativeLastReconciledAt, undefined);
      assert(failed.vanillaCheckedAt! >= started);

      await assert.rejects(
        reconcileVanillaRun(personal, randomUUID(), api),
        /run not found/i,
      );
      const local = await save({ execution: "local" });
      await assert.rejects(
        reconcileVanillaRun(personal, local, api),
        /does not use hosted agent execution/,
      );
      assert.equal(
        (await personal.get("run", local)).vanillaCheckedAt,
        undefined,
      );

      const company = new PostgresStore(`workspace:${randomUUID()}`, pool);
      await query(
        "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Acme','user_owner')",
        [company.owner],
      );
      const deleting = await save({}, company);
      await query(
        "INSERT INTO lux_run_data_deletions(id,owner,run_id,requested_by,state,deletion_started_at) VALUES($1,$2,$3,'user_owner','deleting',now())",
        [randomUUID(), company.owner, deleting],
      );
      await assert.rejects(
        reconcileVanillaRun(company, deleting, api),
        /Run data is being deleted/,
      );
      // A deletion first waits for its run to stop, which takes checks.
      const stopping = await save({}, company);
      await query(
        "INSERT INTO lux_run_data_deletions(id,owner,run_id,requested_by,state) VALUES($1,$2,$3,'user_owner','stopping')",
        [randomUUID(), company.owner, stopping],
      );
      await reconcileVanillaRun(company, stopping, api);
      assert((await company.get("run", stopping)).vanillaCheckedAt);
      const kept = await save({}, company);
      await reconcileVanillaRun(company, kept, api);
      assert((await company.get("run", kept)).vanillaCheckedAt);
    } finally {
      await pool.end();
      await db.close();
    }
  },
);
