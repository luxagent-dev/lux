// A run that cannot finish must not hold a hosted run slot forever. PostgreSQL,
// admission and dispatch are real; only the paid providers are synthetic.
// Failure cases: a lost create response, a lost vault response, a revoked key
// or a permanent provider error holds a slot forever; a run is released while
// its session may still appear; a release claims cleanup was confirmed, hides
// a running session, or abandons a session Lux pays for; a revoked key cannot
// be replaced; a long Claude session can never be read; a paused run holds a
// platform slot; a resumed run exceeds platform capacity.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { S3Client } from "@aws-sdk/client-s3";
import { migrate } from "../scripts/migrate.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { agentSchema, MODEL, projectSchema } from "../src/domain.ts";
import {
  activeRunCount,
  command,
  enqueue,
  hostedRunCount,
  HOSTED_RUN_LIMIT,
} from "../src/hosted-runs.ts";
import { changeRunBudget } from "../src/run-budget.ts";
import { reconcileVanillaRun } from "../src/vanilla.ts";
import { operationalHealth } from "../src/operation-backlog.ts";
import { requireProviderKeyFree } from "../src/provider-key-changes.ts";
import { runsCleanup } from "../src/customer-lifecycle.ts";
import { recordModelUsage } from "../src/costs.ts";
import { seal } from "../src/secrets.ts";

const MINUTE = 60000;

test(
  "stuck and paused hosted runs release their slots",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_[a-z0-9_]+$/);
    const schema = `stuck_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString: url });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const isolated = new URL(url);
    isolated.searchParams.set("options", `-c search_path=${schema}`);
    Object.assign(process.env, {
      DATABASE_URL: isolated.toString(),
      APP_ORIGIN: "https://lux.test",
      LUX_RUNTIME: "hosted",
      LUX_HOSTED_ANTHROPIC_API_KEY: "",
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      LUX_CSRF_SECRET: "test-only",
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "test",
      CLERK_SECRET_KEY: "test",
      CLERK_WEBHOOK_SIGNING_SECRET: "test",
      CRON_SECRET: "test",
      S3_BUCKET: "test",
      AWS_REGION: "us-east-1",
    });
    const pool = database();
    const calls: string[] = [];
    let createFails = false;
    let reply: number | undefined;
    let claudeStatus = "idle";
    const answer = JSON.stringify({ findings: [], blockers: [] });
    // Longer than the 2,000 events one history read returns.
    const at = new Date().toISOString();
    const history = [
      {
        id: "evt_user",
        type: "user.message",
        content: [{ type: "text", text: "Test the site" }],
        processed_at: at,
      },
      ...Array.from({ length: 2600 }, (_, index) => ({
        id: `evt_tool_${index}`,
        type: "agent.tool_use",
        name: "bash",
        input: {},
        processed_at: at,
      })),
      {
        id: "evt_answer",
        type: "agent.message",
        content: [{ type: "text", text: answer }],
        processed_at: at,
      },
      {
        id: "evt_idle",
        type: "session.status_idle",
        stop_reason: { type: "end_turn" },
        processed_at: at,
      },
    ];
    t.mock.method(S3Client.prototype, "send", async () => ({}));
    t.mock.method(
      globalThis,
      "fetch",
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const request = new Request(input, init);
        const address = new URL(request.url);
        const path = address.pathname;
        calls.push(`${request.method} ${path}`);
        if (path.includes("/models/")) return Response.json({ id: MODEL });
        if (reply)
          return Response.json(
            { error: { message: "Synthetic failure" } },
            { status: reply },
          );
        if (address.hostname === "api.anthropic.com") {
          if (path.endsWith("/events") && request.method === "GET") {
            const types = address.searchParams.getAll("types[]");
            const events = history.filter(
              (event) => !types.length || types.includes(event.type),
            );
            if (address.searchParams.get("order") === "desc") events.reverse();
            const start = Number(address.searchParams.get("page") || 0);
            const next = start + 100;
            return Response.json({
              data: events.slice(start, next),
              next_page: next < events.length ? String(next) : null,
            });
          }
          if (path === "/v1/files")
            return Response.json({ data: [], has_more: false });
          if (request.method === "GET")
            return Response.json({
              id: "sesn_long",
              agent: {
                id: "agent_long",
                model: { id: "claude-sonnet-5-5" },
                system: null,
              },
              environment_id: "env_long",
              status: claudeStatus,
              created_at: at,
              metadata: {},
              usage: { input_tokens: 10, output_tokens: 5, active_seconds: 1 },
            });
          return Response.json({ id: "deleted", type: "session_deleted" });
        }
        assert.equal(address.hostname, "api.openai.com");
        if (request.method === "POST" && path === "/v1/agents/sessions") {
          if (createFails)
            return Response.json(
              { error: { message: "Response lost" } },
              { status: 500 },
            );
          return Response.json({
            id: `session_${randomUUID()}`,
            status: "running",
            usage: null,
          });
        }
        if (
          request.method === "GET" &&
          ["/v1/agents/sessions", "/v1/vaults"].includes(path)
        )
          return Response.json({ data: [], has_more: false });
        if (path.endsWith("/events")) return Response.json({});
        if (/\/(turns|items|traces)$/.test(path))
          return Response.json({ data: [], has_more: false });
        return Response.json({
          id: path.split("/").at(-1),
          status: "running",
          usage: null,
        });
      },
    );
    const begin = async () => {
      const store = new PostgresStore(`clerk:stuck_${randomUUID()}`);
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
          model: MODEL,
          maxMinutes: 120,
        }),
      );
      const run = await enqueue(
        store,
        agent.id,
        false,
        undefined,
        "api",
        "customer_key",
      );
      return { store, agent, run };
    };
    const patch = (store: PostgresStore, id: string, data: object) =>
      store.query(
        "UPDATE lux_records SET data=data||$3::jsonb WHERE owner=$1 AND kind='run' AND id=$2",
        [store.owner, id, JSON.stringify(data)],
      );
    const ago = (minutes: number) =>
      new Date(Date.now() - minutes * MINUTE).toISOString();
    // A failed provider call rejects; the scheduler logs it and tries again.
    const tick = (store: PostgresStore, id: string) =>
      reconcileVanillaRun(store, id).catch(() => {});
    const attach = async (store: PostgresStore, id: string) => {
      const attempt = (await store.get("run", id)).sessionAttempt!;
      const sessionId = `session_${randomUUID()}`;
      await patch(store, id, {
        state: "running",
        sessionId,
        explorerSessionId: sessionId,
        vanillaStartedAt: at,
        nativeBrowserStartedAt: at,
        nativeBrowserReadyAt: at,
      });
      await store.query(
        "INSERT INTO lux_sessions(session_id,run_id,owner,attempt_id,phase) VALUES($1,$2,$3,$4,'explore')",
        [sessionId, id, store.owner, attempt],
      );
    };
    const settled = async (store: PostgresStore, id: string) =>
      (
        await store.query(
          "SELECT settled_at FROM lux_reservations WHERE owner=$1 AND run_id=$2",
          [store.owner, id],
        )
      ).rows.every((row) => row.settled_at);
    const passed: string[] = [];
    try {
      await migrate(pool);

      // 1. The create response was lost and no session ever appears.
      createFails = true;
      const lost = await begin();
      await tick(lost.store, lost.run.id);
      assert.equal(
        (await lost.store.get("run", lost.run.id)).sessionCreating,
        true,
      );
      await patch(lost.store, lost.run.id, { nativeBrowserStartedAt: ago(4) });
      await tick(lost.store, lost.run.id);
      await patch(lost.store, lost.run.id, { stoppingAt: ago(14) });
      await tick(lost.store, lost.run.id);
      // The session may still appear, so the run keeps its slot.
      assert.equal(
        (await lost.store.get("run", lost.run.id)).state,
        "stopping",
      );
      assert.equal(await hostedRunCount(lost.store), 1);
      await patch(lost.store, lost.run.id, { stoppingAt: ago(16) });
      await tick(lost.store, lost.run.id);
      const lostRun = await lost.store.get("run", lost.run.id);
      assert.equal(lostRun.state, "failed");
      assert.match(lostRun.error!, /OpenAI did not confirm/);
      assert.equal(lostRun.sessionCreating, false);
      assert.equal(await hostedRunCount(lost.store), 0);
      assert(await settled(lost.store, lost.run.id));
      assert.equal(
        calls.filter((call) => call === "POST /v1/agents/sessions").length,
        1,
      );
      createFails = false;
      passed.push("lost create response");

      // 2. Pause during a lost create must not wait for the time limit.
      createFails = true;
      const pausing = await begin();
      await tick(pausing.store, pausing.run.id);
      await command(pausing.store, pausing.run.id, "pause");
      await patch(pausing.store, pausing.run.id, {
        nativeBrowserStartedAt: ago(4),
      });
      await tick(pausing.store, pausing.run.id);
      assert.equal(
        (await pausing.store.get("run", pausing.run.id)).state,
        "stopping",
      );
      await patch(pausing.store, pausing.run.id, { stoppingAt: ago(16) });
      await tick(pausing.store, pausing.run.id);
      assert.equal(await hostedRunCount(pausing.store), 0);
      createFails = false;
      passed.push("pause during a lost create response");

      // 3. A token vault create was lost and no vault ever appears.
      const vault = await begin();
      await patch(vault.store, vault.run.id, {
        state: "stopping",
        stopReason: "API token setup failed",
        stoppingAt: ago(14),
        apiVault: { operationId: randomUUID(), state: "creating" },
      });
      await tick(vault.store, vault.run.id);
      assert.equal(
        (await vault.store.get("run", vault.run.id)).state,
        "stopping",
      );
      await patch(vault.store, vault.run.id, { stoppingAt: ago(16) });
      await tick(vault.store, vault.run.id);
      const vaultRun = await vault.store.get("run", vault.run.id);
      assert(vaultRun.completedAt);
      assert.equal(vaultRun.apiVault!.state, "deleted");
      assert.equal(await hostedRunCount(vault.store), 0);
      passed.push("lost vault response");

      // 4. The customer revoked the key while the agent was running.
      const revoked = await begin();
      await attach(revoked.store, revoked.run.id);
      reply = 401;
      await patch(revoked.store, revoked.run.id, {
        nativeLastReconciledAt: ago(14),
      });
      await tick(revoked.store, revoked.run.id);
      assert.equal(
        (await revoked.store.get("run", revoked.run.id)).state,
        "running",
      );
      await patch(revoked.store, revoked.run.id, {
        nativeLastReconciledAt: ago(16),
      });
      await tick(revoked.store, revoked.run.id);
      assert.equal(
        (await revoked.store.get("run", revoked.run.id)).state,
        "stopping",
      );
      const keyFree = () =>
        requireProviderKeyFree(revoked.store, "openai", "old", "new");
      await assert.rejects(keyFree);
      await patch(revoked.store, revoked.run.id, { stoppingAt: ago(16) });
      await tick(revoked.store, revoked.run.id);
      const revokedRun = await revoked.store.get("run", revoked.run.id);
      assert.equal(revokedRun.state, "blocked");
      assert(revokedRun.completedAt);
      assert.match(revokedRun.error!, /rejected the saved key/);
      assert(revokedRun.error!.includes(revokedRun.sessionId!));
      assert.equal(await hostedRunCount(revoked.store), 0);
      assert.equal(Number(await activeRunCount(revoked.store)), 0);
      assert(await settled(revoked.store, revoked.run.id));
      await keyFree();
      const [report] = await runsCleanup(revoked.store, [revokedRun]);
      assert.equal(report!.cleanupComplete, false);
      const health = await operationalHealth(revoked.store);
      assert.equal(
        health.backlogs.find((item) => item.stage === "stop_cleanup")!.pending,
        0,
      );
      passed.push("revoked key");

      // 5. Any other permanent error releases the slot after a day, not before.
      reply = undefined;
      const broken = await begin();
      await attach(broken.store, broken.run.id);
      await command(broken.store, broken.run.id, "stop");
      reply = 500;
      await patch(broken.store, broken.run.id, { stoppingAt: ago(23 * 60) });
      await tick(broken.store, broken.run.id);
      assert.equal(
        (await broken.store.get("run", broken.run.id)).state,
        "stopping",
      );
      await patch(broken.store, broken.run.id, { stoppingAt: ago(25 * 60) });
      await tick(broken.store, broken.run.id);
      assert.equal(
        (await broken.store.get("run", broken.run.id)).state,
        "blocked",
      );
      assert.equal(await hostedRunCount(broken.store), 0);
      passed.push("permanent provider error");

      // 6. Lux pays for credit runs, so it never gives up on their sessions.
      reply = undefined;
      const credit = await begin();
      await attach(credit.store, credit.run.id);
      await patch(credit.store, credit.run.id, {
        state: "stopping",
        stoppingAt: ago(25 * 60),
        billing: { mode: "prepaid" },
      });
      reply = 401;
      await tick(credit.store, credit.run.id);
      assert.equal(
        (await credit.store.get("run", credit.run.id)).state,
        "stopping",
      );
      await patch(credit.store, credit.run.id, {
        state: "stopped",
        completedAt: at,
      });
      reply = undefined;
      passed.push("credit run keeps cleanup");

      // 7. A Claude session with more than 2,000 events still saves its report.
      const long = await begin();
      await long.store.query(
        "INSERT INTO lux_provider_keys(owner,provider,value,validated) VALUES($1,'anthropic',$2,true)",
        [
          long.store.owner,
          seal("sk-ant-test-never-real", `${long.store.owner}:anthropic`),
        ],
      );
      await attach(long.store, long.run.id);
      await patch(long.store, long.run.id, {
        model: "claude-sonnet-5-5",
        sessionId: "sesn_long",
        explorerSessionId: "sesn_long",
      });
      await long.store.query(
        "UPDATE lux_sessions SET session_id='sesn_long' WHERE owner=$1",
        [long.store.owner],
      );
      for (let attempt = 0; attempt < 4; attempt++)
        await tick(long.store, long.run.id);
      const longRun = await long.store.get("run", long.run.id);
      assert.equal(longRun.state, "completed");
      assert.equal(longRun.vanillaResult, "No suggested fixes found.");
      assert.equal(await hostedRunCount(long.store), 0);
      passed.push("long Claude session");

      // 8. Paused runs free platform slots. Resuming needs a free slot again.
      const held = [];
      for (let index = 0; index < HOSTED_RUN_LIMIT; index++)
        held.push(await begin());
      await assert.rejects(begin, /capacity is full/);
      const first = held[0]!;
      await attach(first.store, first.run.id);
      const working = await first.store.get("run", first.run.id);
      await recordModelUsage(
        first.store,
        working,
        working.sessionAttempt!,
        working.sessionId!,
        "__session__",
        "idle",
        {
          input_tokens: 100,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens: 50,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: 150,
        },
      );
      await patch(first.store, first.run.id, {
        state: "paused",
        remainingMs: 60 * MINUTE,
        budgetPause: {
          at,
          maxCostCents: first.agent.maxCostCents,
          expiresAt: new Date(Date.now() + 60 * MINUTE).toISOString(),
        },
      });
      assert.equal(await hostedRunCount(first.store), HOSTED_RUN_LIMIT - 1);
      // The customer's own limit still counts it.
      assert.equal(Number(await activeRunCount(first.store)), 1);
      const extra = await begin();
      const requestId = randomUUID();
      const raise = (resume: boolean, from: number) =>
        changeRunBudget(first.store, first.run.id, {
          requestId: resume ? randomUUID() : requestId,
          expectedMaxCostCents: from,
          maxCostCents: 900,
          resume,
        });
      const ledger = async () =>
        (
          await first.store.query(
            `SELECT r.reserved_cents AS reserved, a.cents AS account, p.cents AS platform
           FROM lux_reservations r JOIN lux_usage a ON a.owner=r.owner AND a.month=r.month
           JOIN lux_usage p ON p.owner='__platform__' AND p.month=r.month
           WHERE r.attempt_id=$1`,
            [working.sessionAttempt],
          )
        ).rows[0];
      const before = await ledger();
      await assert.rejects(
        raise(true, first.agent.maxCostCents),
        /capacity is full/,
      );
      await first.store.query(
        "INSERT INTO lux_project_limits(owner,project_id,monthly_cents,concurrent_runs) VALUES($1,$2,899,1)",
        [first.store.owner, first.agent.projectId],
      );
      await assert.rejects(
        raise(false, first.agent.maxCostCents),
        /project's monthly spending limit/,
      );
      await first.store.query(
        "UPDATE lux_project_limits SET monthly_cents=900 WHERE owner=$1",
        [first.store.owner],
      );
      const globalLimit = process.env.LUX_MONTHLY_CENTS;
      process.env.LUX_MONTHLY_CENTS = String(
        before.platform + 900 - before.reserved - 1,
      );
      try {
        await assert.rejects(
          raise(false, first.agent.maxCostCents),
          /platform has reached its monthly spending limit/,
        );
      } finally {
        if (globalLimit === undefined) delete process.env.LUX_MONTHLY_CENTS;
        else process.env.LUX_MONTHLY_CENTS = globalLimit;
      }
      await first.store.query(
        "UPDATE lux_limits SET monthly_cents=899 WHERE owner=$1",
        [first.store.owner],
      );
      await assert.rejects(
        raise(false, first.agent.maxCostCents),
        /rest of your monthly spending limit/,
      );
      assert.deepEqual(await ledger(), before);
      assert.equal(
        (await first.store.get("run", first.run.id)).budgetCents,
        undefined,
      );
      await first.store.query(
        "UPDATE lux_limits SET monthly_cents=900 WHERE owner=$1",
        [first.store.owner],
      );
      await raise(false, first.agent.maxCostCents);
      await raise(false, first.agent.maxCostCents);
      const after = {
        reserved: 900,
        account: before.account + 900 - before.reserved,
        platform: before.platform + 900 - before.reserved,
      };
      assert.deepEqual(await ledger(), after);
      const second = held[1]!;
      await patch(second.store, second.run.id, {
        state: "paused",
        remainingMs: 60 * MINUTE,
      });
      await raise(true, 900);
      assert.deepEqual(await ledger(), after);
      // The accepted resume takes its slot before the provider confirms it.
      assert.equal(await hostedRunCount(first.store), HOSTED_RUN_LIMIT);
      await assert.rejects(
        command(second.store, second.run.id, "resume"),
        /capacity is full/,
      );
      assert.equal(
        (await second.store.get("run", second.run.id)).state,
        "paused",
      );
      await patch(extra.store, extra.run.id, {
        state: "stopped",
        completedAt: at,
      });
      await command(second.store, second.run.id, "resume");
      assert.equal(
        (await second.store.get("run", second.run.id)).state,
        "queued",
      );
      passed.push("paused runs");

      await mkdir("test-results/stuck-runs", { recursive: true });
      await writeFile(
        "test-results/stuck-runs/receipt.json",
        JSON.stringify({ passed }, null, 2),
      );
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    }
  },
);
