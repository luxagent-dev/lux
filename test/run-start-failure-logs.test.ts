// Real PostgreSQL and the real dispatcher with a synthetic provider.
// Failure modes: a provider refuses to start a run and the run only says
// "setup failed", with its answer thrown away; a network failure during the
// start leaves no trace; a scheduled run is skipped, or its schedule is
// turned off, and nothing says why.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { enqueueScheduled } from "../src/hosted-runs.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { AgentsAPI } from "../src/provider.ts";
import { Runner } from "../src/runner.ts";
import { seal } from "../src/secrets.ts";
import { dispatchVanilla } from "../src/vanilla.ts";

test(
  "a run that could not start logs what the provider answered",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_[a-z0-9_]+$/);
    const admin = new Pool({ connectionString: url.href });
    const schema = `start_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    url.searchParams.set("options", `-c search_path=${schema}`);
    Object.assign(process.env, {
      DATABASE_URL: url.href,
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    });
    const pool = database();
    t.after(async () => {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    });
    await migrate(pool);
    const lines: Record<string, unknown>[] = [];
    for (const method of ["warn", "error"] as const)
      t.mock.method(console, method, (line: string) => {
        lines.push(JSON.parse(line) as Record<string, unknown>);
      });
    const logged = (message: string, runId?: string) => {
      const found = lines.filter(
        (line) => line.message === message && (!runId || line.runId === runId),
      );
      assert.equal(found.length, 1, `${message}: ${JSON.stringify(lines)}`);
      return found[0]!;
    };

    let answer: () => Response = () => {
      throw new TypeError("fetch failed");
    };
    t.mock.method(
      globalThis,
      "fetch",
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
        new Request(input, init).method === "POST"
          ? answer()
          : Response.json({ data: [], has_more: false }),
    );
    const start = async () => {
      const store = new PostgresStore(`clerk:user_${randomUUID()}`);
      await store.query(
        "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
        [store.owner, seal("sk-test-never-real", `${store.owner}:openai`)],
      );
      const project = await store.insert(
        "project",
        projectSchema.parse({ origin: "https://example.com" }),
      );
      const agent = await store.insert(
        "agent",
        agentSchema.parse({
          projectId: project.id,
          mode: "vanilla",
          maxMinutes: 1,
        }),
      );
      const run = await new Runner(store).startRun(agent.id);
      await dispatchVanilla(5, true, new AgentsAPI("sk-test-never-real"));
      return { store, run, agent };
    };

    const lost = await start();
    const uncertain = logged("provider.request", lost.run.id);
    assert.equal(uncertain.level, "error");
    assert.match(JSON.stringify(uncertain.error), /onnection|fetch failed/);

    answer = () =>
      Response.json(
        { error: { message: "This model is not available.", type: "invalid" } },
        { status: 400 },
      );
    const refused = await start();
    const line = logged(
      "The provider refused to start the agent",
      refused.run.id,
    );
    assert.equal(line.level, "warn");
    assert.equal(line.owner, refused.store.owner);
    assert.match(JSON.stringify(line.error), /This model is not available/);

    const scheduled = await refused.store.insert(
      "agent",
      agentSchema.parse({
        projectId: refused.agent.projectId,
        mode: "vanilla",
        maxMinutes: 1,
        intervalMinutes: 60,
      }),
    );
    await refused.store.update("agent", scheduled.id, {
      nextRunAt: Date.now() - 1000,
    });
    await enqueueScheduled(refused.store, scheduled.id);
    const skipped = logged("A scheduled run could not start");
    assert.equal(skipped.owner, refused.store.owner);
    assert.match(JSON.stringify(skipped.detail), new RegExp(scheduled.id));
    assert.match(JSON.stringify(skipped.error), /"message":"[^"]{10,}/);

    await mkdir("test-results/run-start-failure-logs", { recursive: true });
    await writeFile(
      "test-results/run-start-failure-logs/receipt.json",
      JSON.stringify({ passed: true, lines }, null, 2),
    );
  },
);
