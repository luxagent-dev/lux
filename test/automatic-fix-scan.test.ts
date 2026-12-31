// Failures: choosing an automatic fix reads the account's run history once for
// each waiting bug; a bug that already has a fix run starts another; the daily
// limit of three counts another project's or an older fix, or misses a recent
// one; another account's fix counts; the project is read again for each waiting
// bug; a bug whose project was deleted stops every later automatic fix; a bug is
// fixed though its project has automatic fixes off, or had when it was found;
// each page of bugs that can't be fixed takes another query under the workspace
// lock; the check and the shared rules choose different bugs, or another order.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { enqueueAutomaticRepairs } from "../src/repair-dispatch.ts";
import { eligibleForDraft, severityLevels } from "../src/repair-rules.ts";
import type { RepairSettings } from "../src/repair-plan.ts";

test(
  "automatic fixes read run history once, however many bugs wait",
  { timeout: 120000 },
  async () => {
    const db = await performanceDatabase();
    process.env.DATABASE_URL = db.url;
    const pool = database();
    const owner = `clerk:user_${randomUUID()}`;
    const store = new PostgresStore(owner, pool);
    const hours = (count: number) =>
      new Date(Date.now() - count * 3600000).toISOString();
    const save = (
      kind: string,
      data: Record<string, unknown>,
      recordOwner = owner,
    ) =>
      pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4)",
        [recordOwner, kind, data.id, data],
      );
    const project = async (changes: Record<string, unknown> = {}) => {
      const id = randomUUID();
      await save("project", {
        id,
        createdAt: hours(100),
        origin: "https://shop.test",
        repairSettings: { enabled: true },
        repairEnabledAt: hours(90),
        ...changes,
      });
      return id;
    };
    const bug = async (
      projectId: string,
      state = "completed",
      fixPreference?: string,
    ) => {
      const id = randomUUID(),
        runId = randomUUID();
      await save("run", {
        id: runId,
        createdAt: hours(80),
        agentId: randomUUID(),
        fixPreference,
        state,
        snapshot: { project: { id: projectId } },
      });
      await save("finding", {
        id,
        runId,
        projectId,
        createdAt: hours(80),
        status: "confirmed",
        severity: "high",
      });
      return id;
    };
    const fix = (
      projectId: string,
      createdAt: string,
      findingId: string = randomUUID(),
      recordOwner = owner,
    ) =>
      save(
        "run",
        {
          id: randomUUID(),
          createdAt,
          state: "completed",
          repair: { findingId, revision: 1 },
          snapshot: { project: { id: projectId } },
        },
        recordOwner,
      );
    // The bugs a check tried to fix. No agent exists, so a try starts nothing.
    const tried = async () => {
      await enqueueAutomaticRepairs(store);
      const { rows } = await pool.query(
        "SELECT id::text FROM lux_records WHERE owner=$1 AND kind='finding' AND data ? 'repairAutoAttemptedAt'",
        [owner],
      );
      await pool.query(
        "DELETE FROM lux_records WHERE owner=$1 AND kind='finding'",
        [owner],
      );
      return rows.map((row) => row.id as string);
    };
    try {
      const shop = await project();
      const attempted = await bug(shop);
      await fix(shop, hours(50), attempted);
      assert.deepEqual(await tried(), [], "a bug with a fix run is left alone");

      const busy = await project();
      for (const age of [1, 2, 23]) await fix(busy, hours(age));
      await bug(busy);
      assert.deepEqual(await tried(), [], "three fixes in a day is the limit");

      const limited = await project({
        repairSettings: { enabled: true, dailyLimit: 1 },
      });
      await fix(limited, hours(2));
      await bug(limited);
      assert.deepEqual(await tried(), [], "respect the lower daily limit");
      const budgeted = await project({
        repairSettings: {
          enabled: true,
          dailyBudgetCents: 550,
          maxCostCents: 100,
        },
      });
      await fix(budgeted, hours(3));
      await bug(budgeted);
      assert.deepEqual(
        await tried(),
        [],
        "missing historical cost reserves the maximum",
      );
      await bug(shop, "completed", "manual");
      await bug(shop, "completed", "critical");
      assert.deepEqual(
        await tried(),
        [],
        "the source run can narrow eligibility",
      );
      const quiet = await project();
      for (const age of [1, 23, 25, 48]) await fix(quiet, hours(age));
      const other = `clerk:user_${randomUUID()}`;
      const waiting = await bug(quiet);
      await fix(quiet, hours(1), waiting, other);
      await fix(quiet, hours(1), randomUUID(), other);
      assert.deepEqual(await tried(), [waiting], "two fixes in a day is not");

      await bug(await project({ repairSettings: { enabled: false } }));
      await bug(await project({ repairEnabledAt: hours(70) }));
      assert.deepEqual(await tried(), [], "automatic fixes were off");

      const criticalOnly = await project({
        repairSettings: { enabled: true, minimumSeverity: "critical" },
      });
      const critical = await bug(criticalOnly);
      await store.update("finding", critical, { severity: "critical" });
      for (let i = 0; i < 20; i++) {
        const newer = await bug(criticalOnly);
        await store.update("finding", newer, { severity: "low" });
      }
      assert.deepEqual(await tried(), [critical], "skip newer ineligible bugs");

      const calm = await project();
      const next = await bug(calm);
      await bug(randomUUID());
      assert.deepEqual(await tried(), [next], "a deleted project is skipped");

      // Every mix of project, agent and run rules, compared with the shared rules.
      const agent = randomUUID();
      const choices = [undefined, "manual", "critical"] as const;
      const projects: { id: string; settings: RepairSettings }[] = [];
      for (const minimumSeverity of [undefined, ...severityLevels])
        for (const findingType of [undefined, "new", "regression"] as const) {
          const settings = {
            enabled: true,
            maxCostCents: 100,
            minimumSeverity,
            findingType,
            agentRules: { [agent]: choices[projects.length % 3] },
          } as RepairSettings;
          projects.push({
            id: await project({ repairSettings: settings }),
            settings,
          });
        }
      const expected: string[] = [];
      let made = 0;
      for (const { id: projectId, settings } of projects)
        for (const severity of severityLevels)
          for (const regressionOf of [undefined, randomUUID()]) {
            const id = randomUUID(),
              runId = randomUUID();
            const source = {
              agentId: made % 2 ? agent : randomUUID(),
              fixPreference: choices[made % 5],
            };
            const state = made % 11 ? "completed" : "failed";
            const duplicateOf = made % 13 ? undefined : randomUUID();
            await save("run", { id: runId, state, ...source });
            await save("finding", {
              id,
              runId,
              projectId,
              severity,
              regressionOf,
              duplicateOf,
              createdAt: hours(80),
              status: made % 3 ? "confirmed" : "suspected",
            });
            if (
              state === "completed" &&
              !duplicateOf &&
              eligibleForDraft(
                settings,
                { severity, regressionOf },
                source,
                0,
                0,
              )
            )
              expected.unshift(id);
            made++;
          }
      assert(expected.length > 10 && expected.length < made / 2);
      const chosen: string[] = [];
      for (;;) {
        await enqueueAutomaticRepairs(store);
        const { rows } = await pool.query(
          "SELECT id::text FROM lux_records WHERE owner=$1 AND kind='finding' AND data ? 'repairAutoAttemptedAt' AND NOT id::text=ANY($2::text[])",
          [owner, chosen],
        );
        if (!rows.length) break;
        assert.equal(rows.length, 1, "each check tries one bug");
        chosen.push(rows[0].id);
      }
      assert.deepEqual(chosen, expected, "the newest allowed bug comes first");
      await tried();

      // Runs as large as real ones, which Postgres stores out of line.
      const oldRuns = 500;
      await pool.query(
        `INSERT INTO lux_records(owner,kind,id,data)
         SELECT $1,'run',id,jsonb_build_object('id',id,'state','completed','createdAt',$2::text,'report',$3::text)
         FROM (SELECT gen_random_uuid() id FROM generate_series(1,$4::int)) runs`,
        [owner, hours(200), randomBytes(6000).toString("base64"), oldRuns],
      );
      // Blocks read by the check's statements, with this many bugs waiting.
      const blocks = async (count: number) => {
        for (let index = 0; index < count; index++) await bug(shop, "failed");
        await pool.query("ANALYZE lux_records");
        const statements: [string, unknown[] | undefined][] = [];
        const query = store.query.bind(store);
        store.query = async (...args: Parameters<typeof query>) => {
          statements.push(args as [string, unknown[] | undefined]);
          return query(...args);
        };
        try {
          assert.deepEqual(await tried(), []);
        } finally {
          store.query = query;
        }
        assert(statements.length >= 3);
        assert(
          statements.length <= 6,
          `${count} waiting bugs took ${statements.length} statements`,
        );
        // Postgres can read this small table whole, large runs included, and
        // flips between that and an index as the table grows. A real account is
        // large, so count the blocks its indexes read.
        const client = await pool.connect();
        let total = 0;
        try {
          await client.query("BEGIN; SET LOCAL enable_seqscan=off");
          for (const [sql, values] of statements) {
            const { rows } = await client.query(
              "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + sql,
              values,
            );
            const plan = rows[0]["QUERY PLAN"][0].Plan;
            total += plan["Shared Hit Blocks"] + plan["Shared Read Blocks"];
          }
        } finally {
          await client.query("ROLLBACK");
          client.release();
        }
        return total;
      };
      // Bugs that never qualify, enough for many pages.
      const queries = async (count: number) => {
        await pool.query(
          `WITH bugs AS (
             INSERT INTO lux_records(owner,kind,id,data)
             SELECT $1,'run',id,jsonb_build_object('id',id,'state','failed')
             FROM (SELECT gen_random_uuid() id FROM generate_series(1,$3::int)) runs RETURNING id)
           INSERT INTO lux_records(owner,kind,id,data)
           SELECT $1,'finding',id,jsonb_build_object('id',id,'runId',id,'projectId',$2::text,
             'status','confirmed','severity','high','createdAt',$4::text) FROM bugs`,
          [owner, shop, count, hours(80)],
        );
        let total = 0;
        const { transaction } = store;
        store.transaction = () =>
          assert.fail("Nothing to draft, so the workspace stays free");
        const query = store.query.bind(store);
        store.query = async (...args: Parameters<typeof query>) => {
          total++;
          return query(...args);
        };
        try {
          assert.deepEqual(await tried(), []);
        } finally {
          store.transaction = transaction;
          store.query = query;
        }
        return total;
      };
      const few = await queries(1);
      assert.equal(await queries(500), few, "more bugs take no more queries");
      // Reading the old runs takes about four blocks for each one.
      for (const count of [1, 20]) {
        const read = await blocks(count);
        assert(
          read < oldRuns,
          `${count} waiting bugs read ${read} blocks beside ${oldRuns} old runs`,
        );
      }
    } finally {
      await pool.end();
      await db.close();
    }
  },
);
