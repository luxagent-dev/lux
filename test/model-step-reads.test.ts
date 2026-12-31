// Failures: each update of a Discord thread, or preparing a fix check, loads
// every saved model step of the run; the thread loses an action it showed, its
// order or its count; the fix check misses a saved step to repeat.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { saveConnectedWebhook } from "../src/outgoing-webhook.ts";
import { deliverDiscordRunThreads } from "../src/discord-run-threads.ts";
import { prepareFix } from "../src/fix-check.ts";
import type { safeRequest } from "../src/network.ts";

test(
  "thread updates and fix checks skip a run's model steps",
  { timeout: 120000 },
  async (t) => {
    const db = await performanceDatabase();
    Object.assign(process.env, {
      DATABASE_URL: db.url,
      APP_ORIGIN: "https://lux.test",
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      DISCORD_BOT_TOKEN: "test-bot-token",
      DISCORD_APPLICATION_ID: "123456789012345678",
    });
    const pool = database();
    const store = new PostgresStore(`clerk:user_${randomUUID()}`, pool);
    let modelSteps = 0;
    const query = PostgresStore.prototype.query;
    t.mock.method(
      PostgresStore.prototype,
      "query",
      async function (this: PostgresStore, sql: string, values?: unknown[]) {
        const result = await query.call(this, sql, values);
        modelSteps += result.rows.filter(
          ({ data }) => data?.kind === "trace",
        ).length;
        return result;
      },
    );
    try {
      await saveConnectedWebhook(
        store,
        "discord",
        "https://discord.com/api/webhooks/123456789012345678/secret",
        {
          channelName: "Checks",
          workspaceName: "Shop",
          connectedUserId: "222222222222222222",
          channelId: "333333333333333333",
          guildId: "111111111111111111",
          mentionMe: false,
        },
      );
      const project = await store.insert(
        "project",
        projectSchema.parse({ origin: "https://shop.test" }),
      );
      const agent = await store.insert(
        "agent",
        agentSchema.parse({ mode: "first", projectId: project.id }),
      );
      const run = await store.insert("run", {
        agentId: agent.id,
        source: "discord",
        snapshot: { agent, project },
        state: "running",
        phase: "verify",
        actions: 0,
        deadline: Date.now() + 600000,
        verifierSessionIds: [],
        cleanPasses: 0,
        discoveryVersion: 0,
      });
      const at = (second: number) =>
        new Date(Date.UTC(2026, 11, 1, 10, 0, second)).toISOString();
      const evidence = async (data: object) => {
        const id = randomUUID();
        await pool.query(
          "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'evidence',$2,$3)",
          [store.owner, id, { id, runId: run.id, phase: "verify", ...data }],
        );
        return id;
      };
      const request = (path: string, second: number, status: number) =>
        evidence({
          kind: "http",
          contextId: "verifier",
          createdAt: at(second),
          action: { method: "GET", url: `https://shop.test${path}` },
          observation: { url: `https://shop.test${path}`, status },
        });
      for (let index = 0; index < 150; index++)
        await evidence({
          kind: "trace",
          contextId: run.id,
          createdAt: at(1),
          trace: { source: `step:${index}`, type: "model" },
          action: { action: "Model step" },
          observation: {},
        });
      await request("/basket", 2, 200);
      const failed = await request("/checkout", 3, 500);

      const posted: string[] = [];
      const send: typeof safeRequest = async (target, options) => {
        const path = new URL(target).pathname;
        const answer = (value: unknown) => ({
          status: 200,
          headers: {},
          bytes: Buffer.from(JSON.stringify(value)),
          cookies: [],
        });
        if (options.method === "POST" && !path.endsWith("/threads"))
          posted.push(String(options.body));
        return answer(
          path.endsWith("/messages") && options.method !== "POST"
            ? []
            : { id: String(444444444444444400 + posted.length) },
        );
      };
      await deliverDiscordRunThreads(1, send);
      const { rows } = await pool.query(
        "SELECT last_error FROM lux_discord_run_threads WHERE run_id=$1",
        [run.id],
      );
      assert.deepEqual(rows, [{ last_error: null }]);
      const activity = posted.find((body) => body.includes("/checkout"));
      assert(activity, `The thread shows no activity: ${posted.join("\n")}`);
      assert(activity.indexOf("/checkout") < activity.indexOf("/basket"));
      assert.equal(modelSteps, 0, `The thread read ${modelSteps} model steps`);

      const finding = await store.insert("finding", {
        projectId: project.id,
        runId: run.id,
        title: "Checkout fails",
        status: "confirmed",
        surface: "https://shop.test/checkout",
        method: "GET",
        expected: "Checkout opens",
        assertion: { field: "status", operator: "equals", value: 200 },
        evidenceIds: [failed],
      } as never);
      await store.update("run", run.id, { state: "completed" });
      modelSteps = 0;
      const { check } = await prepareFix(store, finding.id);
      assert.deepEqual(
        check.steps.map((step) => (step.action as { url: string }).url),
        ["https://shop.test/basket", "https://shop.test/checkout"],
      );
      assert.equal(modelSteps, 0, `The check read ${modelSteps} model steps`);
    } finally {
      t.mock.restoreAll();
      await pool.end();
      await db.close();
    }
  },
);
