// Failures: deleting an agent, project or credential, or changing a login,
// downloads every saved run in full; the smaller read loses a field that the
// cleanup rule needs, so an unfinished run no longer blocks the action or a
// finished one does; runs of another agent, project or account count.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { hostedAPI, csrf } from "../src/hosted-api.ts";

test(
  "deletions read only what decides whether each run is cleaned up",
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
    let bytes = 0;
    const query = pg.Client.prototype.query;
    // oxlint-disable-next-line typescript/no-explicit-any -- measures every result on any pooled client.
    pg.Client.prototype.query = function (this: pg.Client, ...args: any[]) {
      const result = (query as (...a: unknown[]) => unknown).apply(this, args);
      if (result instanceof Promise)
        void result.then(
          ({ rows }: pg.QueryResult) =>
            (bytes += rows ? JSON.stringify(rows).length : 0),
          () => {},
        );
      return result;
    } as typeof query;
    const call = async (method: string, path: string, body?: unknown) => {
      bytes = 0;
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
      return { status: response.status, body: await response.text(), bytes };
    };
    const seed = async () => {
      const project = await store.insert(
        "project",
        projectSchema.parse({ name: "Shop", origin: "https://shop.test" }),
      );
      const agent = await store.insert(
        "agent",
        agentSchema.parse({ projectId: project.id, name: "Checkout" }),
      );
      return { project, agent };
    };
    type Saved = Awaited<ReturnType<typeof seed>>;
    const session = (runId: string, id: string, closed = true) =>
      pool.query(
        "INSERT INTO lux_sessions(owner,run_id,session_id,closed) VALUES($1,$2,$3,$4)",
        [owner, runId, id, closed],
      );
    const worker = (runId: string, state: string) =>
      pool.query(
        "INSERT INTO lux_jobs(run_id,owner,token_hash,token_box,state,attempt_id,expires_at) VALUES($2,$1,'x','x',$3,gen_random_uuid(),now())",
        [owner, runId, state],
      );
    const addRun = async (
      { project, agent }: Saved,
      data: Record<string, unknown> = {},
      runOwner = owner,
    ) => {
      const id = randomUUID();
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
        [
          runOwner,
          id,
          {
            id,
            agentId: agent.id,
            state: "completed",
            createdAt: new Date().toISOString(),
            completedAt: new Date().toISOString(),
            execution: "openai_hosted",
            snapshot: { project, agent },
            report: "x".repeat(8000),
            ...data,
          },
        ],
      );
      return id;
    };
    const actions = ({ project, agent }: Saved) =>
      [
        ["PUT", `/api/projects/${project.id}/login-credentials`],
        ["DELETE", `/api/projects/${project.id}/login-credentials`],
        ["DELETE", `/api/projects/${project.id}/credentials`],
        ["DELETE", `/api/agents/${agent.id}`],
        ["DELETE", `/api/projects/${project.id}`],
      ] as const;
    const act = ([method, path]: readonly [string, string]) =>
      call(
        method,
        path,
        path.endsWith("/login-credentials")
          ? method === "PUT"
            ? { username: "sam", password: "secret" }
            : undefined
          : path.endsWith("/credentials")
            ? { name: "TOKEN" }
            : undefined,
      );
    try {
      const vanilla = (saved: Saved, mode = "vanilla") => ({
        execution: undefined,
        snapshot: { ...saved, agent: { ...saved.agent, mode } },
      });
      // Each case is one run, and whether its cleanup is confirmed.
      const cases: Record<
        string,
        [boolean, (saved: Saved) => Promise<unknown>]
      > = {
        "hosted run": [true, (saved) => addRun(saved)],
        "closed blocked run": [
          true,
          (saved) => addRun(saved, { state: "blocked" }),
        ],
        "open blocked run": [
          false,
          (saved) => addRun(saved, { state: "blocked", completedAt: null }),
        ],
        "older hosted run": [true, (saved) => addRun(saved, vanilla(saved))],
        "older fix check without a worker": [
          false,
          (saved) =>
            addRun(saved, { ...vanilla(saved), fixCheck: { steps: [] } }),
        ],
        "older tool run without a worker": [
          false,
          (saved) => addRun(saved, vanilla(saved, "tools")),
        ],
        "local run without a worker": [
          false,
          (saved) =>
            addRun(saved, { ...vanilla(saved), execution: "local_worker" }),
        ],
        "local run with a removed worker": [
          true,
          async (saved) =>
            worker(
              await addRun(saved, { execution: "local_worker" }),
              "retired",
            ),
        ],
        "unconfirmed cleanup": [
          false,
          (saved) =>
            addRun(saved, { cleanupUnconfirmedAt: new Date().toISOString() }),
        ],
        "session being created": [
          false,
          (saved) => addRun(saved, { sessionCreating: true }),
        ],
        "live vault": [
          false,
          (saved) =>
            addRun(saved, { apiVault: { id: "v", state: "deleting" } }),
        ],
        "deleted vault": [
          true,
          (saved) => addRun(saved, { apiVault: { id: "v", state: "deleted" } }),
        ],
        "closed session": [
          true,
          async (saved) =>
            session(await addRun(saved, { sessionId: "one" }), "one"),
        ],
        "open session": [
          false,
          async (saved) => session(await addRun(saved), "two", false),
        ],
        "untracked session": [
          false,
          (saved) => addRun(saved, { sessionId: "lost" }),
        ],
        "untracked first session": [
          false,
          (saved) => addRun(saved, { explorerSessionId: "lost" }),
        ],
        "untracked check session": [
          false,
          (saved) => addRun(saved, { verifierSessionIds: ["lost"] }),
        ],
        "unfinished resource": [
          false,
          async (saved) =>
            pool.query(
              "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'resource',gen_random_uuid(),$2)",
              [owner, { runId: await addRun(saved), state: "pending" }],
            ),
        ],
        "another account's run": [
          true,
          (saved) => addRun(saved, { sessionId: "lost" }, "test:other"),
        ],
        "another project's run": [
          true,
          async () => addRun(await seed(), { sessionId: "lost" }),
        ],
      };
      for (const [name, [confirmed, add]] of Object.entries(cases)) {
        const saved = await seed();
        await addRun(saved);
        await add(saved);
        for (const action of actions(saved)) {
          const result = await act(action);
          if (!confirmed && action[1].endsWith(saved.project.id)) {
            // The agent is still there too, so either reason may be given.
            assert.equal(result.status, 409, `${name}: ${result.body}`);
            continue;
          }
          assert.equal(
            result.status,
            confirmed ? 200 : 409,
            `${name}, ${action.join(" ")}: ${result.body}`,
          );
          if (!confirmed) assert.match(result.body, /cleanup/);
        }
      }

      const busy = await seed();
      for (let index = 0; index < 200; index++) await addRun(busy);
      for (const action of actions(busy)) {
        const result = await act(action);
        assert.equal(result.status, 200, result.body);
        assert(
          result.bytes < 200 * 1000,
          `${action.join(" ")} read ${Math.round(result.bytes / 1024)} KB for 200 runs`,
        );
      }
    } finally {
      pg.Client.prototype.query = query;
      await pool.end();
      await db.close();
    }
  },
);
