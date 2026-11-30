// Failure cases: an overlapping manual start fails instead of waiting; a
// waiting start creates a run while the overlap remains; repeated starts reset
// the wait or create duplicates; the same agent queues behind its own run;
// preflight blocks the chat start before it can wait; the Discord reply loses
// the waiting state; dispatch never starts the waiting run, starts it twice, or
// drops its source; cancel leaves it waiting; a stale wait never ends.
// Real PostgreSQL. Model lookup is offline; sessions and workers are forbidden.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { saveOpenAIKey } from "../src/account-openai.ts";
import { saveConnectedWebhook } from "../src/outgoing-webhook.ts";
import { hostedAPI, failure } from "../src/hosted-api.ts";
import { startQueuedRun } from "../src/hosted-runs.ts";
import { prepareChatRun, startChatRun } from "../src/chat-run.ts";
import { dispatch } from "../src/dispatch.ts";

test(
  "an overlapping manual start waits and begins after the other run ends",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const source = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(source).pathname, /^\/lux_test_/);
    const admin = new Pool({ connectionString: source });
    const schema = `queued_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    const url = new URL(source);
    url.searchParams.set("options", `-c search_path=${schema}`);
    const values = {
      DATABASE_URL: url.toString(),
      APP_ORIGIN: "https://lux.example",
      LUX_BILLING_MODE: "",
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      LUX_CSRF_SECRET: "test",
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "test",
      CLERK_SECRET_KEY: "test",
      CLERK_WEBHOOK_SIGNING_SECRET: "test",
      CRON_SECRET: "test",
      FLY_APP: "lux-test",
      FLY_API_TOKEN: "test",
      FLY_IMAGE: `registry.fly.io/lux-test@sha256:${"a".repeat(64)}`,
      S3_BUCKET: "test",
      AWS_REGION: "us-east-1",
    };
    const previous = new Map(
      Object.keys(values).map((key) => [key, process.env[key]]),
    );
    Object.assign(process.env, values);
    const pool = database();
    t.mock.method(
      globalThis,
      "fetch",
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const request = new Request(input, init);
        assert.equal(request.method, "GET", "No paid session may be created");
        assert.equal(new URL(request.url).hostname, "api.openai.com");
        const path = new URL(request.url).pathname;
        assert.match(path, /^\/v1\/models(?:\/|$)/);
        const model = { id: "gpt-6.2-sol", object: "model" };
        return Response.json(
          path === "/v1/models" ? { object: "list", data: [model] } : model,
        );
      },
    );
    const receipt: Record<string, unknown>[] = [];
    try {
      await migrate(pool);
      const owner = `clerk:${randomUUID()}`;
      const store = new PostgresStore(owner);
      await saveOpenAIKey(store, { apiKey: "sk-offline-test-key" });
      const identity = {
        userId: "111111111111111111",
        workspaceId: "222222222222222222",
        channelId: "333333333333333333",
      };
      await saveConnectedWebhook(
        store,
        "discord",
        "https://discord.com/api/webhooks/444444444444444444/test-token",
        {
          channelName: "lux-testing",
          workspaceName: "Team",
          connectedUserId: identity.userId,
          channelId: identity.channelId,
          guildId: identity.workspaceId,
          mentionMe: false,
        },
      );
      const access = { id: "test", owner, scopes: ["read", "write", "run"] };
      const api = async (path: string, method = "GET", body?: unknown) => {
        const response = await hostedAPI(
          new Request(`https://lux.example/api/v1${path}`, {
            method,
            headers: { "content-type": "application/json" },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }),
          owner,
          access,
          store,
        ).catch(failure);
        return { status: response.status, body: await response.json() };
      };
      // Two agents created the way Discord creates them: default scope on one site.
      const saved = await api("/setup", "POST", {
        project: { origin: "https://docs.example.test" },
        agent: { name: "Docs A", task: "Find bugs.", maxCostCents: 100 },
      });
      assert.equal(saved.status, 201, JSON.stringify(saved.body));
      const second = await api("/setup", "POST", {
        reuseProject: true,
        project: { origin: "https://docs.example.test" },
        agent: { name: "Docs B", task: "Find other bugs.", maxCostCents: 100 },
      });
      assert.equal(second.status, 201, JSON.stringify(second.body));
      const a = saved.body.agent.id as string,
        b = second.body.agent.id as string;

      const first = await api(`/agents/${a}/runs`, "POST", {});
      assert.equal(first.status, 201);
      const firstRun = first.body.id as string;

      const check = await api(`/agents/${b}/preflight`, "POST", {});
      const conflict = check.body.checks.find(
        (item: { label: string }) => item.label === "Run conflict",
      );
      assert.equal(check.body.ready, true);
      assert.equal(conflict.status, "warning");
      receipt.push({ step: "preflight for B", conflict });

      // The user's Discord flow: preview, then the start button.
      const messageId = String((BigInt(Date.now()) - 1420070400000n) << 22n);
      const input = {
        kind: "discord" as const,
        ...identity,
        messageId,
        text: "test Docs B",
      };
      const preview = await prepareChatRun(input, undefined, b);
      assert.equal(preview.kind, "preview");
      if (preview.kind !== "preview") throw Error("Missing review");
      const chat = await startChatRun(
        input,
        undefined,
        b,
        preview.agent.revision,
      );
      assert("waiting" in chat, JSON.stringify(chat));
      assert.equal(
        chat.waiting,
        "Waiting for Docs A to finish. This run starts automatically after that.",
      );
      assert.equal(chat.link, `https://lux.example/#agent/${b}`);
      const replay = await startChatRun(
        input,
        undefined,
        b,
        preview.agent.revision,
      );
      assert("waiting" in replay && replay.replayed);
      receipt.push({ step: "Discord start for B", reply: chat });

      let agentB = await store.get("agent", b);
      const requestedAt = agentB.queuedStart!.requestedAt;
      assert.equal(agentB.queuedStart!.waitingForRunId, firstRun);
      assert.equal(agentB.queuedStart!.source, "discord");
      const runsFor = async (id: string) =>
        (await store.list("run")).filter((run) => run.agentId === id);
      assert.equal((await runsFor(b)).length, 0);

      const again = await api(`/agents/${b}/runs`, "POST", {});
      assert.equal(again.status, 202);
      assert.equal(again.body.queued, true);
      assert.equal(again.body.requestedAt, requestedAt);
      assert.equal((await runsFor(b)).length, 0);
      const own = await api(`/agents/${a}/runs`, "POST", {});
      assert.equal(own.status, 409);
      assert.match(own.body.error, /already has an unfinished run/);
      receipt.push({ step: "repeat starts", B: again.status, A: own.status });

      const unchanged = (await store.get("agent", b)).updatedAt;
      await startQueuedRun(store, b);
      assert.equal((await runsFor(b)).length, 0);
      assert((await store.get("agent", b)).queuedStart);
      assert.equal((await store.get("agent", b)).updatedAt, unchanged);

      const cancelled = await api(`/agents/${b}/queued-start`, "DELETE");
      assert.equal(cancelled.status, 200);
      assert.equal((await store.get("agent", b)).queuedStart, undefined);
      await startQueuedRun(store, b);
      assert.equal((await runsFor(b)).length, 0);
      receipt.push({ step: "cancel", status: cancelled.status });

      const waiting = await startChatRun(
        {
          ...input,
          messageId: String(BigInt(messageId) + 1n),
        },
        undefined,
        b,
        preview.agent.revision,
      );
      assert("waiting" in waiting);
      await store.update("run", firstRun, { state: "completed" });
      await dispatch();
      const started = await runsFor(b);
      assert.equal(started.length, 1);
      assert.equal(started[0]!.source, "discord");
      agentB = await store.get("agent", b);
      assert.equal(agentB.queuedStart, undefined);
      assert.equal(agentB.queuedStartError, undefined);
      await dispatch();
      assert.equal((await runsFor(b)).length, 1);
      receipt.push({
        step: "dispatch after A ended",
        runId: started[0]!.id,
        source: started[0]!.source,
      });

      await store.update("run", started[0]!.id, { state: "completed" });
      const blocker = await api(`/agents/${b}/runs`, "POST", {});
      assert.equal(blocker.status, 201);
      const late = await api(`/agents/${a}/runs`, "POST", {});
      assert.equal(late.status, 202);
      await store.update("agent", a, {
        queuedStart: {
          ...(await store.get("agent", a)).queuedStart!,
          requestedAt: new Date(Date.now() - 26 * 3600_000).toISOString(),
        },
      });
      await startQueuedRun(store, a);
      const expired = await store.get("agent", a);
      assert.equal(expired.queuedStart, undefined);
      assert.equal(
        expired.queuedStartError,
        "Docs B did not finish in time, so this run did not start.",
      );
      assert.equal((await runsFor(a)).length, 1);
      receipt.push({ step: "expiry", error: expired.queuedStartError });

      await mkdir("test-results", { recursive: true });
      await writeFile(
        "test-results/queued-start.json",
        JSON.stringify(
          {
            command:
              "LUX_TEST_DATABASE_URL=postgres://…/lux_test_x node scripts/test-suite.mjs unit test/queued-start.test.ts",
            environment:
              "Real PostgreSQL schema; offline model lookup; no sessions or workers",
            steps: receipt,
          },
          null,
          2,
        ) + "\n",
      );
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
      for (const [key, value] of previous)
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
  },
);
