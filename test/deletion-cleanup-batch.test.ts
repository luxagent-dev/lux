// Failures: deleting a project or agent, or removing a project credential,
// checks cleanup with several statements per run, so a long run history holds
// the account lock for seconds; a batched check skips a run; a run whose
// cleanup is unconfirmed no longer blocks deletion or credential removal.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import pg from "pg";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { hostedAPI, csrf } from "../src/hosted-api.ts";
import { Runner } from "../src/runner.ts";

test(
  "deletion checks run cleanup with a fixed number of statements",
  { timeout: 120000 },
  async () => {
    const db = await performanceDatabase();
    process.env.DATABASE_URL = db.url;
    Object.assign(process.env, {
      LUX_CSRF_SECRET: "c".repeat(64),
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      APP_ORIGIN: "https://lux.test",
    });
    const pool = database();
    const userId = `user_${randomUUID()}`,
      owner = `clerk:${userId}`;
    const store = new PostgresStore(owner, pool);
    let statements = 0;
    const query = pg.Client.prototype.query;
    // oxlint-disable-next-line typescript/no-explicit-any -- counts every statement on any pooled client.
    pg.Client.prototype.query = function (this: pg.Client, ...args: any[]) {
      statements++;
      return (query as (...a: unknown[]) => unknown).apply(this, args);
    } as typeof query;
    const receipt: Record<string, unknown> = {};
    const call = async (method: string, path: string, body?: unknown) => {
      statements = 0;
      const started = performance.now();
      const response = await hostedAPI(
        new Request(`https://lux.test${path}`, {
          method,
          body: body === undefined ? undefined : JSON.stringify(body),
          headers: {
            origin: "https://lux.test",
            "x-lux-csrf": csrf(owner),
            "content-type": "application/json",
          },
        }),
        owner,
        undefined,
        new PostgresStore(owner, pool),
        { userId, email: "delete@example.test" },
      ).catch((error: { status?: number; message: string }) =>
        Response.json({ error: error.message }, { status: error.status }),
      );
      return {
        status: response.status,
        body: await response.text(),
        statements,
        ms: Math.round(performance.now() - started),
      };
    };
    // A project with one agent and `count` finished runs whose cleanup is
    // confirmed; `open` leaves one run's model session open.
    const seed = async (count: number, open = false) => {
      const project = await store.insert(
        "project",
        projectSchema.parse({
          name: `Delete ${count}`,
          origin: "https://delete.test",
        }),
      );
      await pool.query(
        "INSERT INTO lux_secrets(owner,project_id,name,value) VALUES($1,$2,'TOKEN','sealed')",
        [owner, project.id],
      );
      const agent = await store.insert(
        "agent",
        agentSchema.parse({ projectId: project.id, name: `Delete ${count}` }),
      );
      const started = await new Runner(store).startRun(agent.id);
      const template = {
        ...(await store.get("run", started.id)),
        state: "completed",
        completedAt: new Date().toISOString(),
        sessionId: undefined,
      };
      await pool.query("DELETE FROM lux_records WHERE owner=$1 AND id=$2", [
        owner,
        started.id,
      ]);
      await pool.query("DELETE FROM lux_jobs WHERE run_id=$1", [started.id]);
      const ids = Array.from({ length: count }, () => randomUUID());
      await pool.query(
        `INSERT INTO lux_records(owner,kind,id,data)
         SELECT $1,'run',id,$3::jsonb || jsonb_build_object('id',id)
         FROM unnest($2::uuid[]) AS id`,
        [owner, ids, JSON.stringify(template)],
      );
      await pool.query(
        `INSERT INTO lux_jobs(run_id,owner,token_hash,token_box,state,attempt_id,expires_at)
         SELECT id,$1,'x','x','retired',gen_random_uuid(),now() FROM unnest($2::uuid[]) AS id`,
        [owner, ids],
      );
      await pool.query(
        `INSERT INTO lux_sessions(owner,run_id,session_id,closed)
         SELECT $1,id,'session-'||id,NOT ($3 AND n=1)
         FROM unnest($2::uuid[]) WITH ORDINALITY AS t(id,n)`,
        [owner, ids, open],
      );
      return { project, agent };
    };
    const remove = async (count: number) => {
      const { project, agent } = await seed(count);
      const credential = await call(
        "DELETE",
        `/api/projects/${project.id}/credentials`,
        { name: "TOKEN" },
      );
      const agentDelete = await call("DELETE", `/api/agents/${agent.id}`);
      const projectDelete = await call("DELETE", `/api/projects/${project.id}`);
      for (const result of [credential, agentDelete, projectDelete])
        assert.equal(result.status, 200, result.body);
      return { credential, agentDelete, projectDelete };
    };
    try {
      const few = await remove(3);
      const many = await remove(300);
      receipt.statements = {
        runs3: {
          credential: few.credential.statements,
          agent: few.agentDelete.statements,
          project: few.projectDelete.statements,
        },
        runs300: {
          credential: many.credential.statements,
          agent: many.agentDelete.statements,
          project: many.projectDelete.statements,
        },
      };
      receipt.ms300 = {
        credential: many.credential.ms,
        agent: many.agentDelete.ms,
        project: many.projectDelete.ms,
      };
      for (const step of [
        "credential",
        "agentDelete",
        "projectDelete",
      ] as const)
        // The first request can also run one-time process checks.
        assert(
          many[step].statements <= few[step].statements,
          `${step}: ${few[step].statements} statements for 3 runs, ${many[step].statements} for 300`,
        );

      // One open session among many confirmed runs still blocks both.
      const { project, agent } = await seed(50, true);
      const refusedCredential = await call(
        "DELETE",
        `/api/projects/${project.id}/credentials`,
        { name: "TOKEN" },
      );
      assert.equal(refusedCredential.status, 409);
      assert.match(
        refusedCredential.body,
        /Finish resource cleanup before removing credentials\./,
      );
      const refusedAgent = await call("DELETE", `/api/agents/${agent.id}`);
      assert.equal(refusedAgent.status, 409);
      assert.match(
        refusedAgent.body,
        /Finish and verify resource cleanup before deletion\./,
      );
      await store.get("agent", agent.id);
      receipt.refusedWithOneOpenSession = {
        credential: refusedCredential.status,
        agent: refusedAgent.status,
      };
      receipt.result = "passed";
    } finally {
      pg.Client.prototype.query = query;
      await mkdir("test-results", { recursive: true });
      await writeFile(
        "test-results/deletion-cleanup-batch.json",
        JSON.stringify(receipt, null, 2),
      );
      await pool.end();
      await db.close();
    }
  },
);
