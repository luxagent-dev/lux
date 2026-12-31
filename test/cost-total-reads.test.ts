// Failures: this month's cost totals download every saved run in full, or read
// every run a second time to see which ones opened a session; the
// smaller read loses a field the totals need, so a run moves to another source
// or project, loses its markup, or is charged for a sandbox it did not use; a
// deleted run, an old run without a model or a run without a project breaks the
// totals; last month's runs or another account's runs count; each total unpacks
// every saved run, although its cost facts are also saved apart; a run saved
// before those facts, or a session missing from its records, is counted wrong.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { accountCost, projectCosts, runSourceCosts } from "../src/costs.ts";
import { recordRunAttribution } from "../src/run-attribution.ts";
import type { Run } from "../src/domain.ts";

test(
  "monthly cost totals read only what they add up",
  { timeout: 120000 },
  async () => {
    const db = await performanceDatabase();
    process.env.DATABASE_URL = db.url;
    process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    const pool = database();
    const owner = `clerk:user_${randomUUID()}`;
    const store = new PostgresStore(owner, pool);
    let bytes = 0;
    let sweeps = 0;
    let reads: Parameters<typeof store.query>[] = [];
    const query = store.query.bind(store);
    store.query = async (...args: Parameters<typeof query>) => {
      reads.push(args);
      const result = await query(...args);
      if (result.rows.length > 200 && "data" in result.rows[0]) sweeps++;
      bytes += JSON.stringify(result.rows).length;
      return result;
    };
    const month = new Date();
    month.setUTCDate(1);
    month.setUTCHours(0, 0, 0, 0);
    const at = (minutes: number) =>
      new Date(month.getTime() + minutes * 60000).toISOString();
    const shop = randomUUID(),
      blog = randomUUID();
    const billing = (markupPercent: number, usageVersion?: number) => ({
      mode: "prepaid",
      modelPayer: "customer",
      markupPercent,
      ...(usageVersion ? { usageVersion } : {}),
    });
    // A run lasting ten minutes; its sandbox costs 10 x 1500 micros.
    const facts = (data: Record<string, unknown> = {}) => ({
      id: randomUUID(),
      createdAt: at(0),
      vanillaStartedAt: at(2),
      completedAt: at(12),
      source: "web",
      model: "gpt-6-luna",
      execution: "openai_hosted",
      billing: billing(0),
      snapshot: {
        agent: { mode: "vanilla" },
        project: { id: shop, name: "Shop" },
      },
      ...data,
    });
    type Facts = ReturnType<typeof facts>;
    const addSession = async (id: string, micros: number) => {
      await pool.query(
        "INSERT INTO lux_sessions(owner,run_id,session_id,closed) VALUES($1,$2,$3,true)",
        [owner, id, `session-${id}`],
      );
      await pool.query(
        `INSERT INTO lux_model_usage(owner,run_id,attempt_id,session_id,turn_id,phase,model,state,estimated_usd_micros)
         VALUES($1,$2,$2,$3,'turn','explore','gpt-6-luna','estimated',$4)`,
        [owner, id, `session-${id}`, micros],
      );
    };
    const save = async (run: Facts, runOwner = owner, withFacts = true) => {
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
        [
          runOwner,
          run.id,
          { ...run, report: randomBytes(6000).toString("base64") },
        ],
      );
      if (withFacts)
        await recordRunAttribution(
          new PostgresStore(runOwner, pool),
          run as unknown as Run,
        );
    };
    const worked = (run: Facts, micros: number) =>
      pool.query(
        `INSERT INTO lux_reservations(owner,run_id,attempt_id,month,reserved_minutes,machine_started_at,machine_stopped_at,worker_estimated_usd_micros)
         VALUES($1,$2,gen_random_uuid(),date_trunc('month',now())::date,1,now(),now(),$3)`,
        [owner, run.id, micros],
      );
    try {
      const web = facts({ billing: billing(20, 1) });
      await save(web, owner, false);
      await addSession(web.id, 1000);
      await worked(web, 500);
      const claude = facts({ model: "claude-opus-5", source: "api" });
      await save(claude);
      await addSession(claude.id, 100);
      const check = facts({ source: "api", fixCheck: { steps: [] } });
      await save(check);
      await addSession(check.id, 10);
      const tools = facts({
        source: "api",
        snapshot: {
          agent: { mode: "coverage" },
          project: { id: blog, name: "Blog" },
        },
      });
      await save(tools);
      await addSession(tools.id, 1);
      // Saved before runs had a model, a source or a session start.
      const early = facts({
        model: undefined,
        source: undefined,
        vanillaStartedAt: undefined,
        completedAt: at(20),
        billing: undefined,
        snapshot: {
          agent: { mode: "vanilla" },
          project: { id: blog, name: "Blog" },
        },
      });
      await save(early);
      await addSession(early.id, 7);
      const deleted = facts({
        source: "slack",
        hasNativeSession: true,
        missingUsageSessions: 1,
        snapshot: {
          agent: { mode: "vanilla" },
          project: { id: "unattributed", name: "Deleted project" },
        },
      });
      const erase = (run: Facts) =>
        pool.query(
          "INSERT INTO lux_run_attribution(owner,run_id,project_id,project_name,facts) VALUES($1,$2,$3,$4,$5)",
          [
            owner,
            run.id,
            run.snapshot.project.id,
            run.snapshot.project.name,
            run,
          ],
        );
      await erase(deleted);
      // It opened a session, but the session was never recorded.
      await erase(facts({ source: "cli", hasNativeSession: true }));
      // The run names a session that has no record, so it adds no sandbox.
      await save(facts({ source: "cli", sessionId: "lost" }));
      await save(facts({ createdAt: at(-1), source: "old" }));
      await save(facts({ source: "other" }), "test:other");

      const sources = Object.fromEntries(
        (await runSourceCosts(store)).sources.map(({ source, ...rest }) => [
          source,
          [
            rest.runs,
            rest.modelEstimatedMicros,
            rest.workerEstimatedMicros,
            rest.sandboxEstimatedMicros,
          ],
        ]),
      );
      assert.deepEqual(sources, {
        web: [1, 1200, 600, 15000],
        api: [3, 111, 0, 0],
        unattributed: [1, 7, 0, 30000],
        slack: [1, 0, 0, 15000],
        cli: [2, 0, 0, 15000],
      });
      const totals = async (ids?: string[]) =>
        Object.fromEntries(
          (await projectCosts(store, ids)).projects.map((entry) => [
            entry.projectId,
            [
              entry.name,
              entry.runs,
              entry.modelEstimatedMicros,
              entry.workerEstimatedMicros,
              entry.sandboxEstimatedMicros,
              entry.incomplete,
            ],
          ]),
        );
      const projects = {
        [shop]: ["Shop", 5, 1310, 600, 30000, false],
        [blog]: ["Blog", 2, 8, 0, 30000, false],
        unattributed: ["Deleted project", 1, 0, 0, 15000, true],
      };
      assert.deepEqual(await totals(), projects);
      assert.deepEqual(await totals([blog]), { [blog]: projects[blog] });
      assert.deepEqual(await totals([]), {});

      for (let index = 0; index < 200; index++) {
        const run = facts();
        await save(run);
        await addSession(run.id, 1);
        await worked(run, 0);
      }
      await pool.query("ANALYZE");
      for (const [name, read] of [
        ["by source", () => runSourceCosts(store)],
        ["by project", () => projectCosts(store)],
        ["for the account", () => accountCost(store)],
      ] as const) {
        bytes = sweeps = 0;
        reads = [];
        await read();
        assert(sweeps <= 1, `Totals ${name} listed every run again`);
        let blocks = 0;
        for (const [sql, values] of reads) {
          const plan = (
            await pool.query(
              `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`,
              values,
            )
          ).rows[0]["QUERY PLAN"][0].Plan;
          blocks += plan["Shared Hit Blocks"] + plan["Shared Read Blocks"];
        }
        // Unpacking 200 saved runs once takes at least 800 blocks.
        assert(blocks < 800, `Totals ${name} read ${blocks} blocks`);
        assert(
          bytes < 200 * 1500,
          `Totals ${name} read ${Math.round(bytes / 1024)} KB for 200 runs`,
        );
      }
    } finally {
      await pool.end();
      await db.close();
    }
  },
);
