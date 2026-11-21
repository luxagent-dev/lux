// Exercise the saved-agent review, authenticated start, concurrent retries and
// stale approvals against real PostgreSQL. Provider model lookup is offline;
// creating sessions or workers is forbidden by the test transport.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { saveConnectedWebhook } from "../src/outgoing-webhook.ts";
import { saveOpenAIKey } from "../src/account-openai.ts";
import { prepareChatRun, startChatRun } from "../src/chat-run.ts";
import { hostedAPI } from "../src/hosted-api.ts";
import { slackChatPreview } from "../src/chat-preview.ts";
import { renderDiscord } from "../src/discord-components.ts";

test(
  "one saved review starts once on Slack and Discord despite concurrent clicks",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const source = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(source).pathname, /^\/lux_test_/);
    const admin = new Pool({ connectionString: source });
    const schema = `start_${randomUUID().replaceAll("-", "")}`;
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
    let modelLookups = 0;
    t.mock.method(
      globalThis,
      "fetch",
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const request = new Request(input, init);
        assert.equal(
          request.method,
          "GET",
          "No paid model session or worker may be created",
        );
        assert.equal(new URL(request.url).hostname, "api.openai.com");
        assert.match(new URL(request.url).pathname, /^\/v1\/models\//);
        modelLookups++;
        return Response.json({
          id: "gpt-6.2-sol",
          object: "model",
          created: 1,
          owned_by: "test",
        });
      },
    );
    const receipts = [];
    try {
      await migrate(pool);
      for (const kind of ["slack", "discord"] as const) {
        const owner = `clerk:${randomUUID()}`;
        const store = new PostgresStore(owner);
        await saveOpenAIKey(store, { apiKey: "sk-offline-test-key" });
        const identity =
          kind === "slack"
            ? { userId: "U12345678", workspaceId: "T123", channelId: "C123" }
            : {
                userId: "111111111111111111",
                workspaceId: "222222222222222222",
                channelId: "333333333333333333",
              };
        await saveConnectedWebhook(
          store,
          kind,
          kind === "slack"
            ? "https://hooks.slack.com/services/T123/B123/secret"
            : "https://discord.com/api/webhooks/444444444444444444/test-token",
          {
            channelName: "bugs",
            workspaceName: "Team",
            connectedUserId: identity.userId,
            channelId: identity.channelId,
            ...(kind === "slack"
              ? { teamId: identity.workspaceId, botToken: "xoxb-test" }
              : { guildId: identity.workspaceId }),
            mentionMe: false,
          },
        );
        await pool.query(
          "UPDATE lux_webhooks SET slack_mentions_enabled=true WHERE owner=$1",
          [owner],
        );
        const access = { id: "test", owner, scopes: ["read", "write", "run"] };
        const savedResponse = await hostedAPI(
          new Request("https://lux.example/api/v1/setup", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              project: { origin: "https://example.test" },
              agent: {
                name: "Dailyo",
                task: "Find reproducible bugs.",
                maxCostCents: 100,
              },
            }),
          }),
          owner,
          access,
          store,
        );
        assert.equal(
          savedResponse.status,
          201,
          await savedResponse.clone().text(),
        );
        const saved = await savedResponse.json();
        const stamp = Date.now();
        const messageId =
          kind === "slack"
            ? `${Math.floor(stamp / 1000)}.123456`
            : String((BigInt(stamp) - 1420070400000n) << 22n);
        const input = { kind, ...identity, messageId, text: "test Dailyo" };
        const preview = await prepareChatRun(input);
        assert.equal(preview.kind, "preview");
        if (preview.kind !== "preview") throw Error("Missing review");
        const card =
          kind === "slack"
            ? slackChatPreview(preview.agent, messageId)
            : renderDiscord(
                {
                  text: "",
                  card: {
                    kind: "chat-preview",
                    agent: preview.agent,
                    messageId,
                  },
                },
                "https://lux.example",
                "receipt",
              );
        assert.doesNotMatch(JSON.stringify(card), /Estimated cost/);
        assert.match(JSON.stringify(card), /Projected cost limit/);
        const [first, second] = await Promise.all([
          startChatRun(
            input,
            undefined,
            saved.agent.id,
            preview.agent.revision,
          ),
          startChatRun(
            input,
            undefined,
            saved.agent.id,
            preview.agent.revision,
          ),
        ]);
        assert.equal(first.runId, second.runId);
        assert.equal((await store.list("run")).length, 1);
        const costResponse = await hostedAPI(
          new Request(`https://lux.example/api/v1/runs/${first.runId}/cost`),
          owner,
          access,
          store,
        );
        assert.equal(costResponse.status, 200);
        const cost = await costResponse.json();
        assert.equal(cost.budgetKind, "projected");
        assert.equal(cost.budgetMicros, 1000000);

        const count = await pool.query(
          "SELECT count(*)::int AS n FROM lux_sessions WHERE owner=$1",
          [owner],
        );
        assert.equal(count.rows[0].n, 0);
        await store.update("agent", saved.agent.id, {
          task: "Changed assignment",
        });
        const freshId =
          kind === "slack"
            ? `${Math.floor(stamp / 1000)}.123457`
            : String(((BigInt(stamp) - 1420070400000n) << 22n) + 1n);
        await assert.rejects(
          startChatRun(
            { ...input, messageId: freshId },
            undefined,
            saved.agent.id,
            preview.agent.revision,
          ),
          /changed/,
        );
        receipts.push({
          kind,
          runId: first.runId,
          concurrentClicks: 2,
          createdRuns: 1,
          staleApprovalRejected: true,
          modelSessions: 0,
          costLimit: { amountMicros: cost.budgetMicros, kind: cost.budgetKind },
          card,
        });
      }
      await mkdir("test-results/start-craft", { recursive: true });
      await writeFile(
        "test-results/start-craft/chat-journey.json",
        JSON.stringify(
          { passed: true, modelLookups, paidCalls: 0, receipts },
          null,
          2,
        ),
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
