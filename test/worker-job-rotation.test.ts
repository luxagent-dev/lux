// Failure cases: a job whose run record is missing makes the whole dispatch
// tick fail, so no other worker is cleaned up; and when the oldest worker jobs
// keep failing, a newer expired job is never reached, so its machine is never
// destroyed. Worker hosts are synthetic; PostgreSQL is real.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { Runner } from "../src/runner.ts";
import { dispatch } from "../src/dispatch.ts";
import { AgentsAPI } from "../src/provider.ts";
import { seal } from "../src/secrets.ts";
import type { WorkerHost, WorkerMachine } from "../src/worker-host.ts";

test(
  "worker cleanup reaches every job despite stuck or orphaned jobs",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_[a-z0-9_]+$/);
    const schema = `jobs_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString: url });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const isolated = new URL(url);
    isolated.searchParams.set("options", `-c search_path=${schema}`);
    process.env.DATABASE_URL = isolated.toString();
    process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    delete process.env.LUX_HOSTED_ANTHROPIC_API_KEY;
    process.env.LUX_RUNTIME = "hosted";
    const pool = database();
    const owner = `clerk:jobs_${randomUUID()}`;
    const store = new PostgresStore(owner);
    const destroyed: string[] = [];
    const host: WorkerHost = {
      async list() {
        return [];
      },
      async get(id) {
        if (id.startsWith("stuck-"))
          throw new Error("Synthetic worker host failure");
        return {
          id,
          name: id,
          state: "started",
          config: { metadata: {} },
        } satisfies WorkerMachine;
      },
      async create() {
        throw new Error("No worker is created in this test.");
      },
      async destroy(machine) {
        destroyed.push(machine.id);
      },
    };
    const api = new AgentsAPI("sk-test-never-real");
    t.mock.method(globalThis, "fetch", async () => {
      throw new Error("No provider call is expected.");
    });
    try {
      await migrate(pool);
      await store.query(
        "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
        [owner, seal("sk-test-never-real", `${owner}:openai`)],
      );
      const project = await store.insert(
        "project",
        projectSchema.parse({ origin: "https://example.com" }),
      );
      const agent = await store.insert(
        "agent",
        agentSchema.parse({ projectId: project.id, maxMinutes: 1 }),
      );
      const template = await new Runner(store).startRun(agent.id);
      const job = async (machineId: string, ageMinutes: number) => {
        const run = await store.insert("run", {
          ...template,
          state: "stopping",
        });
        await store.query(
          `INSERT INTO lux_jobs(run_id,owner,token_hash,token_box,state,machine_id,
             attempt_id,created_at,started_at,expires_at)
           VALUES($1,$2,'','','active',$3,$4,now()-make_interval(mins=>$5),
             now()-make_interval(mins=>$5),now()-interval '1 minute')`,
          [run.id, owner, machineId, randomUUID(), ageMinutes],
        );
        return run.id;
      };
      const jobState = async (runId: string) =>
        (
          await store.query("SELECT state FROM lux_jobs WHERE run_id=$1", [
            runId,
          ])
        ).rows[0]?.state;
      const now = Date.now();
      t.mock.timers.enable({ apis: ["Date"], now });

      // A job whose run record is gone must not stop the rest of the tick.
      await store.query(
        `INSERT INTO lux_jobs(run_id,owner,token_hash,token_box,state,machine_id,
           attempt_id,created_at,expires_at)
         VALUES($1,$2,'','','active','orphan-machine',$3,now()-interval '2 hours',
           now()-interval '1 minute')`,
        [randomUUID(), owner, randomUUID()],
      );
      const afterOrphan = await job("healthy-after-orphan", 60);
      let orphanTickFailed = false;
      try {
        await dispatch(host, api);
      } catch {
        orphanTickFailed = true;
      }
      assert.equal(orphanTickFailed, false);
      assert(destroyed.includes("healthy-after-orphan"));
      assert.equal(await jobState(afterOrphan), "retired");
      await store.query(
        "DELETE FROM lux_jobs WHERE machine_id='orphan-machine'",
      );

      // Fifty older jobs keep failing; a newer expired job is still reached.
      for (let index = 0; index < 50; index++)
        await job(`stuck-${index}`, 50 - index);
      const newest = await job("healthy-newest", 0);
      let ticks = 0;
      for (; ticks < 3 && !destroyed.includes("healthy-newest"); ticks++) {
        t.mock.timers.setTime(now + (ticks + 1) * 60000);
        await dispatch(host, api);
      }
      assert(destroyed.includes("healthy-newest"));
      assert.equal(await jobState(newest), "retired");

      await mkdir("test-results/worker-job-rotation", { recursive: true });
      await writeFile(
        "test-results/worker-job-rotation/receipt.json",
        JSON.stringify(
          {
            passed: true,
            orphanTickFailed,
            stuckOlderJobs: 50,
            ticksUntilNewestMachineDestroyed: ticks,
          },
          null,
          2,
        ),
      );
    } finally {
      t.mock.timers.reset();
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);
