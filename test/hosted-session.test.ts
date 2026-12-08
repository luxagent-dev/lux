// Failure cases: a hosted run never expires, pause is ignored, Stop loses a
// session created during cancellation, resume duplicates a session, and test
// cleanup ignores workerless runs. Vendors are synthetic; PostgreSQL is real.
// State | event / condition | next state
// queued/running | pause | pausing (save remaining allowance)
// pausing | provider idle or no session | paused
// paused | resume with time remaining | running, or queued without a session
// queued/running | deadline elapsed | stopping
// any unfinished state | stop | stopping (repeat requests are idempotent)
// stopping | provider idle and deletion succeeds | stopped
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { Runner } from "../src/runner.ts";
import { command } from "../src/hosted-runs.ts";
import { requestAccountDeletion } from "../src/account-openai.ts";
import { dispatchVanilla } from "../src/vanilla.ts";
import { AgentsAPI } from "../src/provider.ts";
import { seal } from "../src/secrets.ts";
import { nativeBrowserToken } from "../src/native-browser-access.ts";
import { workerAPI } from "../src/worker-api.ts";

test(
  "hosted session can pause, resume, expire and clean up without a worker",
  {
    skip: !process.env.LUX_TEST_DATABASE_URL,
  },
  async (t) => {
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_[a-z0-9_]+$/);
    const schema = `session_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString: url });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const isolated = new URL(url);
    isolated.searchParams.set("options", `-c search_path=${schema}`);
    process.env.DATABASE_URL = isolated.toString();
    process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    delete process.env.LUX_HOSTED_ANTHROPIC_API_KEY;
    const pool = database();
    const owner = `clerk:session_${randomUUID()}`;
    const store = new PostgresStore(owner);
    const calls: string[] = [];
    let status = "running";
    let sessionCount = 0;
    let sessionId = "session-test";
    t.mock.method(
      globalThis,
      "fetch",
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const request = new Request(input, init);
        const path = new URL(request.url).pathname;
        assert.equal(new URL(request.url).hostname, "api.openai.com");
        calls.push(`${request.method} ${path}`);
        if (path.endsWith("/events")) {
          const body = await request.json();
          status = body.events[0].type.endsWith("cancel") ? "idle" : "running";
          return Response.json({});
        }
        if (path.endsWith("/turns"))
          return Response.json({ data: [], has_more: false });
        if (request.method === "POST") {
          sessionCount += 1;
          sessionId =
            sessionCount === 1
              ? "session-test"
              : `session-test-${sessionCount}`;
          return Response.json({ id: sessionId, status, usage: null });
        }
        return Response.json({ id: sessionId, status, usage: null });
      },
    );
    const api = new AgentsAPI("sk-test-never-real");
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
        agentSchema.parse({
          projectId: project.id,
          mode: "vanilla",
          maxMinutes: 1,
        }),
      );
      const run = await new Runner(store).startRun(agent.id);
      assert(run.deadline <= Date.now() + 60000);
      await command(store, run.id, "pause");
      await dispatchVanilla(5, true, api);
      assert.equal((await store.get("run", run.id)).state, "paused");
      assert(!calls.some((call) => call.startsWith("POST")));
      await command(store, run.id, "resume");
      await dispatchVanilla(5, true, api);
      assert.equal((await store.get("run", run.id)).state, "running");
      // The synthetic provider must report the same readiness handshake as MCP.
      const attached = await store.get("run", run.id);
      await workerAPI(
        new Request("https://lux.test/api/worker/native-browser", {
          method: "POST",
          headers: {
            authorization: `Bearer ${nativeBrowserToken(owner, attached)}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            runId: run.id,
            requestId: randomUUID(),
            method: "bootstrap",
            args: [],
          }),
        }),
        "native-browser",
      );
      const creates = calls.filter(
        (call) => call === "POST /v1/agents/sessions",
      ).length;
      await command(store, run.id, "pause");
      await dispatchVanilla(5, false, api);
      await dispatchVanilla(5, false, api);
      assert.equal((await store.get("run", run.id)).state, "paused");
      await command(store, run.id, "resume");
      assert.equal(
        calls.filter((call) => call === "POST /v1/agents/sessions").length,
        creates,
      );
      await store.update("run", run.id, { deadline: Date.now() - 1 });
      await dispatchVanilla(5, true, api);
      assert.equal((await store.get("run", run.id)).state, "stopping");
      await dispatchVanilla(5, false, api);
      await dispatchVanilla(5, false, api);
      assert.equal((await store.get("run", run.id)).state, "stopped");
      assert(
        calls.some(
          (call) => call === "DELETE /v1/agents/sessions/session-test",
        ),
      );
      // A running session with no new usage or actions for 30 minutes ends,
      // so a stuck session does not hold a run slot until its time limit.
      status = "running";
      const stuck = await new Runner(store).startRun(agent.id);
      await dispatchVanilla(5, true, api);
      await dispatchVanilla(5, true, api);
      const watched = await store.get("run", stuck.id);
      assert.equal(watched.state, "running");
      assert(watched.progressMark);
      await dispatchVanilla(5, true, api);
      assert.equal((await store.get("run", stuck.id)).state, "running");
      await store.update("run", stuck.id, {
        progressAt: new Date(Date.now() - 31 * 60000).toISOString(),
      });
      await dispatchVanilla(5, true, api);
      await dispatchVanilla(5, false, api);
      await dispatchVanilla(5, false, api);
      const idle = await store.get("run", stuck.id);
      assert.equal(idle.state, "stopped");
      assert.equal(idle.stopReason, "No progress for 30 minutes");
      const paused = await new Runner(store).startRun(agent.id);
      await command(store, paused.id, "pause");
      await dispatchVanilla(5, false, api);
      await store.query(
        "UPDATE lux_records SET data=jsonb_set(data,'{createdAt}',to_jsonb($2::text)) WHERE id=$1 AND owner=$3",
        [paused.id, new Date(Date.now() - 12 * 60000).toISOString(), owner],
      );
      // An expired paused run without a session stops in the tick that notices it.
      await dispatchVanilla(5, false, api);
      const expiredPaused = await store.get("run", paused.id);
      assert.equal(expiredPaused.state, "stopped");
      assert.equal(expiredPaused.stopReason, "Time limit reached");
      // Deletion must stop every native lifecycle state before erasing the
      // provider credential. A deleted account cannot leave a slot stranded.
      const deletedStates: string[] = [];
      const creating = new Map<string, string>();
      t.mock.method(api, "findAttempt", async (attempt: string) => {
        const id = creating.get(attempt);
        return id
          ? ({ id, status: "idle", usage: null } as Awaited<
              ReturnType<AgentsAPI["findAttempt"]>
            >)
          : undefined;
      });
      for (const state of [
        "queued",
        "creating",
        "running",
        "paused",
        "pausing",
        "stopping",
        "blocked",
      ] as const) {
        const deletedOwner = `clerk:user_deleted_${randomUUID().replaceAll("-", "")}`;
        const deleted = new PostgresStore(deletedOwner);
        await deleted.query(
          "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
          [deletedOwner, seal("sk-test-never-real", `${deletedOwner}:openai`)],
        );
        const deletedProject = await deleted.insert(
          "project",
          projectSchema.parse({ origin: "https://example.com" }),
        );
        const deletedAgent = await deleted.insert(
          "agent",
          agentSchema.parse({
            projectId: deletedProject.id,
            mode: "vanilla",
            maxMinutes: 1,
          }),
        );
        let deletedRun = await new Runner(deleted).startRun(deletedAgent.id);
        if (state === "creating") {
          const attempt = randomUUID();
          creating.set(attempt, "session-delete-creating");
          deletedRun = await deleted.update("run", deletedRun.id, {
            sessionCreating: true,
            sessionAttempt: attempt,
          });
        } else if (state !== "queued") {
          const sessionId = `session-delete-${state}`;
          deletedRun = await deleted.update("run", deletedRun.id, {
            state,
            sessionId,
            explorerSessionId: sessionId,
            sessionAttempt: randomUUID(),
          });
          await deleted.query(
            "INSERT INTO lux_sessions(session_id,run_id,owner) VALUES($1,$2,$3)",
            [sessionId, deletedRun.id, deletedOwner],
          );
        }
        status = "running";
        const createsBeforeDeletion = calls.filter(
          (call) => call === "POST /v1/agents/sessions",
        ).length;
        await requestAccountDeletion(deleted);
        await requestAccountDeletion(deleted);
        assert.equal(
          (await deleted.get("run", deletedRun.id)).state,
          "stopping",
        );
        assert(
          (
            await deleted.query(
              "SELECT value FROM lux_openai_keys WHERE owner=$1",
              [deletedOwner],
            )
          ).rows[0].value,
        );
        for (let attempt = 0; attempt < 3; attempt++)
          await dispatchVanilla(5, false, api);
        assert.equal(
          (await deleted.get("run", deletedRun.id)).state,
          "stopped",
        );
        assert.equal(
          calls.filter((call) => call === "POST /v1/agents/sessions").length,
          createsBeforeDeletion,
        );
        deletedStates.push(state);
      }
      await mkdir("test-results/readiness-f04-stop", { recursive: true });
      await writeFile(
        "test-results/readiness-f04-stop/receipt.json",
        JSON.stringify(
          {
            passed: true,
            deletedStates,
            newPaidSessions: 0,
            repeatedDeletionSafe: true,
          },
          null,
          2,
        ),
      );
      await mkdir("test-results/hosted-session", { recursive: true });
      await writeFile(
        "test-results/hosted-session/receipt.json",
        JSON.stringify(
          {
            passed: true,
            commands: ["pause", "resume", "expire", "cleanup"],
            paidCalls: 0,
            calls,
          },
          null,
          2,
        ),
      );
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);
