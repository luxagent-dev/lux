// Failures: stopping a run that paused at its budget waits for more checks
// although its agent is idle; the run says that evidence was lost when all of
// it was saved; the sandbox keeps running; the agent's last message is missing.
// PostgreSQL, trace storage and the provider adapter are real. Only the
// provider's HTTP API is synthetic, so no paid work starts.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { PostgresStore } from "../src/postgres.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { seal } from "../src/secrets.ts";
import { reconcileVanillaRun } from "../src/vanilla.ts";

test(
  "stopping a run that paused at its budget ends at the first check",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_/);
    const schema = "paused_" + randomUUID().replaceAll("-", "");
    const admin = new Pool({ connectionString: url.href });
    await admin.query("CREATE SCHEMA " + schema);
    url.searchParams.set("options", "-c search_path=" + schema);
    const pool = new Pool({ connectionString: url.href });
    process.env.LUX_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
    process.env.LUX_CSRF_SECRET ||= "synthetic-paused-run-secret";
    const store = new PostgresStore("paused:test", pool);
    const at = (second: number) =>
      new Date(Date.UTC(2026, 11, 22, 2, 4, second)).toISOString();
    const text = (value: string) => [{ type: "text", text: value }];
    const events = [
      { id: "evt_task", type: "user.message", content: text("Test it") },
      { id: "evt_note", type: "agent.message", content: text("Found a lead") },
      {
        id: "evt_paused",
        type: "session.status_idle",
        stop_reason: { type: "budget_reached" },
      },
    ].map((event, second) => ({ ...event, processed_at: at(second) }));
    let deleted = false;
    const realFetch = globalThis.fetch;
    t.mock.method(
      globalThis,
      "fetch",
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const { hostname, pathname } = new URL(request.url);
        if (hostname !== "api.anthropic.com") return realFetch(input, init);
        if (pathname === "/v1/files")
          return Response.json({ data: [], has_more: false });
        if (pathname.endsWith("/events"))
          return Response.json({ data: events, next_page: null });
        assert.match(pathname, /^\/v1\/sessions\/sesn_paused(\/archive)?$/);
        if (request.method === "DELETE") deleted = true;
        return Response.json({
          id: "sesn_paused",
          agent: {
            id: "agent_paused",
            model: { id: "claude-sonnet-5-5" },
            system: null,
          },
          environment_id: "env_paused",
          status: "idle",
          created_at: at(0),
          metadata: {},
          usage: { input_tokens: 1000, output_tokens: 100 },
        });
      },
    );
    try {
      await migrate(pool);
      await store.query(
        "INSERT INTO lux_provider_keys(owner,provider,value,validated) VALUES($1,'anthropic',$2,true)",
        [store.owner, seal("synthetic-key", `${store.owner}:anthropic`)],
      );
      const project = await store.insert(
        "project",
        projectSchema.parse({ origin: "https://example.test" }),
      );
      const agent = await store.insert(
        "agent",
        agentSchema.parse({
          projectId: project.id,
          mode: "vanilla",
          model: "claude-sonnet-5-5",
        }),
      );
      const attempt = randomUUID();
      const run = await store.insert("run", {
        agentId: agent.id,
        snapshot: { project, agent },
        execution: "openai_hosted",
        model: "claude-sonnet-5-5",
        state: "stopping",
        stopReason: "Stopped by user",
        phase: "explore",
        actions: 1,
        verifierSessionIds: [],
        deadline: Date.now() + 15 * 60000,
        cleanPasses: 0,
        discoveryVersion: 1,
        sessionId: "sesn_paused",
        explorerSessionId: "sesn_paused",
        sessionAttempt: attempt,
      });
      await store.query(
        "INSERT INTO lux_sessions(session_id,run_id,owner,attempt_id,phase) VALUES('sesn_paused',$1,$2,$3,'explore')",
        [run.id, store.owner, attempt],
      );

      // Production checks a stopping run about once a minute.
      let checks = 0;
      const errors: string[] = [];
      while (
        checks < 6 &&
        (await store.get("run", run.id)).state !== "stopped"
      ) {
        checks++;
        await reconcileVanillaRun(store, run.id).catch((error: Error) =>
          errors.push(error.message),
        );
      }
      const stopped = await store.get("run", run.id);
      const messages = (
        await store.query(
          "SELECT data->>'message' AS message FROM lux_records WHERE owner=$1 AND kind='event' AND data->>'runId'=$2",
          [store.owner, run.id],
        )
      ).rows.map((row) => row.message as string);
      await mkdir("test-results", { recursive: true });
      await writeFile(
        "test-results/stop-paused-run.json",
        JSON.stringify(
          {
            command:
              "LUX_TEST_DATABASE_URL=<disposable database> node --import ./test/offline-openai.ts --test test/stop-paused-run.test.ts",
            checksUntilStopped: checks,
            errors,
            state: stopped.state,
            events: messages,
          },
          null,
          2,
        ) + "\n",
      );
      assert.equal(stopped.state, "stopped");
      assert(deleted, "The provider session is removed");
      const items = (await store.forRun("evidence", run.id))
        .map((e) => e.trace?.itemId)
        .filter(Boolean);
      assert.deepEqual(
        items,
        events.map((event) => event.id),
      );
      assert.deepEqual(errors, []);
      assert.equal(checks, 1);
      assert(!messages.some((m) => /could not be retained/.test(m)));
    } finally {
      await pool.end();
      await admin.query("DROP SCHEMA " + schema + " CASCADE");
      await admin.end();
    }
  },
);
