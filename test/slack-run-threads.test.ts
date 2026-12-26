import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { database, PostgresStore } from "../src/postgres.ts";
import {
  saveConnectedWebhook,
  queueReportedFinding,
} from "../src/outgoing-webhook.ts";
import { deliverSlackRunThreads } from "../src/slack-run-threads.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import type { safeRequest } from "../src/network.ts";

test(
  "Slack run thread recovers lost posts and sends updates once",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async () => {
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_[a-z0-9_]+$/);
    process.env.DATABASE_URL = url;
    process.env.APP_ORIGIN = "https://luxagent.dev";
    process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    const pool = database();
    const directory = new URL("../migrations/", import.meta.url);
    for (const file of (await readdir(directory))
      .filter((name) => name.endsWith(".sql"))
      .sort())
      await pool.query(await readFile(new URL(file, directory), "utf8"));
    const owner = `slack-thread-${randomUUID()}`;
    const store = new PostgresStore(owner);
    await saveConnectedWebhook(
      store,
      "slack",
      "https://hooks.slack.com/services/T123/B123/secret",
      {
        channelName: "#test",
        workspaceName: "Test",
        connectedUserId: "U12345678",
        teamId: "T123",
        channelId: "C12345678",
        botToken: "xoxb-test-token",
        mentionMe: true,
      },
    );
    const projectId = randomUUID();
    const agentId = randomUUID();
    const project = {
      ...projectSchema.parse({ origin: "https://1sc.dev" }),
      id: projectId,
      createdAt: new Date().toISOString(),
    };
    const agent = {
      ...agentSchema.parse({
        mode: "first",
        projectId,
        name: "1sc <signed-in> bug check",
        task: "Check the site.",
        notificationEvents: ["finding.confirmed", "run.failed"],
      }),
      id: agentId,
      createdAt: new Date().toISOString(),
    };
    await store.query(
      "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'project',$2,$3)",
      [owner, projectId, JSON.stringify(project)],
    );
    await store.query(
      "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'agent',$2,$3)",
      [owner, agentId, JSON.stringify(agent)],
    );
    const run = await store.insert("run", {
      agentId,
      source: "slack",
      snapshot: { agent, project },
      state: "queued",
      phase: "explore",
      actions: 0,
      deadline: Date.now() + 600000,
      verifierSessionIds: [],
      cleanPasses: 0,
      discoveryVersion: 0,
    });
    const messages: { ts: string; text: string; thread_ts?: string }[] = [];
    let lostRoot = true;
    let lostFinal = true;
    let counter = 0;
    const response = (value: unknown) => ({
      status: 200,
      headers: {},
      bytes: Buffer.from(JSON.stringify(value)),
      cookies: [],
    });
    const send: typeof safeRequest = async (target, options) => {
      const parsed = new URL(target);
      assert.equal(options.headers?.authorization, "Bearer xoxb-test-token");
      const method = parsed.pathname.split("/").at(-1);
      if (method === "conversations.history")
        return response({
          ok: true,
          messages: messages.filter((message) => !message.thread_ts),
        });
      if (method === "conversations.replies")
        return response({
          ok: true,
          messages: messages.filter(
            (message) =>
              !message.thread_ts ||
              message.thread_ts === parsed.searchParams.get("ts"),
          ),
        });
      const body = JSON.parse(String(options.body));
      assert.equal(body.channel, "C12345678");
      if (method === "chat.update") {
        const message = messages.find((item) => item.ts === body.ts);
        assert(message);
        message.text = body.text;
        return response({ ok: true, ts: body.ts });
      }
      assert.equal(method, "chat.postMessage");
      const message = {
        ts: `12345.${String(++counter).padStart(6, "0")}`,
        text: body.text,
        ...(body.thread_ts ? { thread_ts: body.thread_ts } : {}),
      };
      messages.push(message);
      if (!body.thread_ts && lostRoot) {
        lostRoot = false;
        throw new Error("Slack accepted the root but lost its response.");
      }
      if (body.text.includes("Run result:") && lostFinal) {
        lostFinal = false;
        throw new Error("Slack accepted the result but lost its response.");
      }
      return response({ ok: true, ts: message.ts });
    };
    assert.equal(await deliverSlackRunThreads(1, send), 0);
    assert.equal(messages.length, 1);
    const slug = (
      await store.query("SELECT lux_workspace_slug($1) AS slug", [store.owner])
    ).rows[0].slug;
    assert.equal(
      messages[0]!.text,
      `<https://luxagent.dev/${slug}/run/1|Queued: 1sc &lt;signed-in&gt; bug check>`,
    );
    await pool.query(
      "UPDATE lux_slack_run_threads SET next_attempt_at=now() WHERE run_id=$1",
      [run.id],
    );
    assert.equal(await deliverSlackRunThreads(1, send), 1);
    assert.equal(messages.length, 1);
    await store.update("run", run.id, { state: "running" });
    assert.equal(await deliverSlackRunThreads(1, send), 1);
    assert.match(messages[0]!.text, /Running:/);
    const findingId = randomUUID();
    await store.query(
      "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'finding',$2,$3)",
      [
        owner,
        findingId,
        JSON.stringify({
          runId: run.id,
          status: "confirmed",
          title: "Confirmed issue",
          id: findingId,
        }),
      ],
    );
    await queueReportedFinding(store, { id: findingId, status: "confirmed" });
    assert.equal(
      (
        await store.query(
          "SELECT count(*)::int AS count FROM lux_webhook_deliveries WHERE owner=$1",
          [owner],
        )
      ).rows[0].count,
      0,
    );
    await store.update("run", run.id, { state: "completed", actions: 3 });
    assert.equal(await deliverSlackRunThreads(1, send), 0);
    await pool.query(
      "UPDATE lux_slack_run_threads SET next_attempt_at=now() WHERE run_id=$1",
      [run.id],
    );
    assert.equal(await deliverSlackRunThreads(1, send), 1);
    assert.equal(messages.length, 2);
    assert.equal(messages[1]!.thread_ts, messages[0]!.ts);
    assert.match(messages[1]!.text, /Confirmed issue/);
    assert.match(messages[1]!.text, /<@U12345678>/);
    await store.update("run", run.id, { state: "completed" });
    assert.equal(await deliverSlackRunThreads(1, send), 0);
    assert.equal(messages.length, 2);
    const quietAgent = {
      ...agent,
      notificationEvents: ["finding.confirmed" as const],
    };
    const quiet = await store.insert("run", {
      agentId,
      snapshot: { agent: quietAgent, project },
      state: "queued",
      phase: "explore",
      actions: 0,
      deadline: Date.now() + 600000,
      verifierSessionIds: [],
      cleanPasses: 0,
      discoveryVersion: 0,
    });
    assert.equal(
      (
        await store.query(
          "SELECT count(*)::int AS count FROM lux_slack_run_threads WHERE run_id=$1",
          [quiet.id],
        )
      ).rows[0].count,
      0,
    );
    const blocked = await store.insert("run", {
      agentId,
      source: "slack",
      snapshot: run.snapshot,
      state: "queued",
      phase: "explore",
      actions: 0,
      deadline: Date.now() + 600000,
      verifierSessionIds: [],
      cleanPasses: 0,
      discoveryVersion: 0,
    });
    await store.update("run", blocked.id, {
      state: "blocked",
      error: "OpenAI usage_limit_exceeded: Provider billing limit reached.",
    });
    assert.equal(await deliverSlackRunThreads(1, send), 1);
    assert.match(messages.at(-1)!.text, /Blocked:/);
    assert.match(
      messages.at(-1)!.text,
      /\nTesting stopped early\. The reason is in Lux\.$/,
    );
    assert(!messages.at(-1)!.text.includes("about $0.00"));
    await store.update("run", blocked.id, {
      state: "failed",
      error: "Worker could not recover.",
    });
    assert.equal(await deliverSlackRunThreads(1, send), 1);
    assert.match(messages.at(-1)!.text, /Run result: Failed/);
    assert.match(
      messages.at(-1)!.text,
      /\nTesting stopped early\. The reason is in Lux\.$/,
    );
    assert.equal(
      (
        await store.query(
          "SELECT count(*)::int AS count FROM lux_webhook_deliveries WHERE owner=$1",
          [owner],
        )
      ).rows[0].count,
      0,
    );
    await pool.query("DELETE FROM lux_webhooks WHERE owner=$1", [owner]);
    await pool.query("DELETE FROM lux_records WHERE owner=$1", [owner]);
    await pool.end();
  },
);
