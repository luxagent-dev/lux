// Failures this catches, listed before the code was written: an answer with the
// wrong readers; a private answer that Slack hides because its thread is empty;
// an answer to somebody who is not connected.
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { performanceDatabase } from "./performance-database.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { saveConnectedWebhook } from "../src/outgoing-webhook.ts";
import { PostgresStore } from "../src/postgres.ts";
import { answerSlackEvent, answerSlackMention } from "../src/slack-mention.ts";
import { typedAddressMessage } from "../src/repository-address.ts";

test("each Slack answer goes to its readers", async () => {
  const database = await performanceDatabase();
  Object.assign(process.env, {
    DATABASE_URL: database.url,
    APP_ORIGIN: "https://lux.test",
    SLACK_SIGNING_SECRET: "synthetic",
    LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    LUX_CSRF_SECRET: "test",
    NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "test",
    CLERK_SECRET_KEY: "test",
    CLERK_WEBHOOK_SIGNING_SECRET: "test",
    CRON_SECRET: "test",
    S3_BUCKET: "test",
    AWS_REGION: "us-east-1",
  });
  const store = new PostgresStore(`clerk:user_${randomUUID()}`, database.pool);
  try {
    await saveConnectedWebhook(
      store,
      "slack",
      "https://hooks.slack.com/services/T000/B000/synthetic",
      {
        channelName: "bugs",
        workspaceName: "Team",
        connectedUserId: "U111",
        teamId: "T000",
        channelId: "C111",
        botToken: "xoxb-synthetic",
        mentionMe: false,
      },
    );
    const project = await store.insert(
      "project",
      projectSchema.parse({ origin: "https://shop.example.com" }),
    );
    const agent = await store.insert(
      "agent",
      agentSchema.parse({ projectId: project.id, name: "Checkout" }),
    );
    let sequence = 0;
    const ask = async (
      text: string,
      thread?: string,
      user = "U111",
      ok = true,
    ) => {
      const sent: { method: string; body: any }[] = [];
      const ts = `1700000000.${String(++sequence).padStart(6, "0")}`;
      const error = await answerSlackMention(
        "T000",
        { user, channel: "C111", ts, ...(thread ? { thread_ts: thread } : {}) },
        text,
        async (url, options) => {
          sent.push({
            method: new URL(url).pathname.replace("/api/", ""),
            body: JSON.parse(String(options.body)),
          });
          return {
            status: 200,
            headers: {},
            bytes: Buffer.from(JSON.stringify({ ok })),
          } as never;
        },
      ).then(
        () => undefined,
        (error) => error,
      );
      assert.equal(Boolean(error), !ok, String(error));
      return { ts, sent, error };
    };

    for (const [text, answer] of [
      ["limits", /Monthly spending limit/],
      ["keys", /No billing keys saved/],
      ["api GET /account", /Command completed/],
      [`preflight ${agent.id}`, /Ready: /],
      ['key "Checkout" reset', /provider default/],
      ["a command added later", /./],
      ["api PUT /x token=abc123", /Remove credentials/],
    ] as const)
      for (const thread of [undefined, "1690000000.000001"]) {
        const { sent } = await ask(text, thread);
        assert.equal(sent.length, 1, text);
        const { method, body } = sent[0]!;
        assert.equal(method, "chat.postEphemeral", text);
        assert.equal(body.user, "U111");
        assert.equal(body.thread_ts, thread);
        assert.match(body.text, answer, text);
        assert(!("private" in body));
      }

    for (const [text, answer] of [
      ["help", /Use @Lux feed/],
      ["feed", /No suggested fixes yet/],
      ["projects", /shop\.example\.com|[a-f0-9-]{36}/],
      ["test Checkout", /Checkout/],
      [`agent ${agent.id}`, /Checkout/],
    ] as const) {
      const { ts, sent } = await ask(text);
      assert.equal(sent.length, 1, text);
      const { method, body } = sent[0]!;
      assert.equal(method, "chat.postMessage", text);
      assert.equal(body.thread_ts, ts);
      assert(!("user" in body) && !("private" in body));
      assert.match(body.text, answer, text);
    }

    // A refused start leaves a short answer in the thread and a private reason.
    for (const text of [
      "test an app that is not saved",
      "run Unknown",
      "launch not-an-address",
    ])
      for (const thread of [undefined, "1690000000.000001"]) {
        const { ts, sent } = await ask(text, thread);
        assert.deepEqual(
          sent.map(({ method, body }) => [method, body.thread_ts, body.user]),
          [
            ["chat.postMessage", ts, undefined],
            ["chat.postEphemeral", thread, "U111"],
          ],
          text,
        );
        const [short, reason] = sent.map(({ body }) => body.text);
        assert.equal(short, "Lux could not complete this action.");
        assert.notEqual(reason, short);
      }
    const held = await ask("run Unknown", undefined, "U111", false);
    assert.equal(held.sent.length, 2);
    assert.match(String(held.error), /Slack reply failed/);

    // The same answer from a signed request, as Slack sends it.
    const signed = async (event: Record<string, unknown>, secret: string) => {
      const work: (() => Promise<void>)[] = [];
      const sent: { url: string; body: any }[] = [];
      const body = JSON.stringify({
        type: "event_callback",
        team_id: "T000",
        event: {
          type: "app_mention",
          user: "U111",
          channel: "C111",
          ts: "1700000000.999999",
          text: "<@U999> limits",
          ...event,
        },
      });
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = createHmac("sha256", secret)
        .update(`v0:${timestamp}:${body}`)
        .digest("hex");
      const response = await answerSlackEvent(
        new Request("https://lux.test/api/integrations/slack/events", {
          method: "POST",
          headers: {
            "x-slack-request-timestamp": timestamp,
            "x-slack-signature": `v0=${signature}`,
          },
          body,
        }),
        (task) => work.push(task),
        async (url, options) => {
          sent.push({ url, body: JSON.parse(String(options.body)) });
          return {
            status: 200,
            headers: {},
            bytes: Buffer.from('{"ok":true}'),
          } as never;
        },
      );
      assert.equal(response.status, 200);
      for (const task of work) await task();
      return sent;
    };
    for (const [value, expected] of [
      ["1690000000.000001", "1690000000.000001"],
      [undefined, undefined],
      [null, undefined],
      [5, undefined],
    ]) {
      const [only, ...more] = await signed({ thread_ts: value }, "synthetic");
      assert.equal(more.length, 0);
      assert.equal(only!.url, "https://slack.com/api/chat.postEphemeral");
      assert.equal(only!.body.channel, "C111");
      assert.equal(only!.body.user, "U111");
      assert.equal(only!.body.thread_ts, expected);
      assert.match(only!.body.text, /Monthly spending limit/);
    }
    for (const link of [
      "<http://readme.md|readme.md>",
      "<http://1.0.0.5|1.5>",
      "<http://github.com/acme|github.com/acme>",
      "<http://localhost:3000|localhost:3000>",
    ]) {
      const sent = await signed(
        { text: `<@U999> launch ${link}`, ts: `1700000000.${++sequence}` },
        "synthetic",
      );
      assert.equal(sent[1]?.body.text, typedAddressMessage, link);
    }
    assert.deepEqual(await signed({ bot_id: "B1" }, "synthetic"), []);
    await assert.rejects(signed({}, "other"), /Slack request is invalid/);

    for (const text of ["limits", "run Unknown"])
      assert.deepEqual((await ask(text, undefined, "U222")).sent, []);
  } finally {
    await database.close();
  }
});
