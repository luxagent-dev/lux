import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { Pool } from "pg";
import {
  chatAuthorization,
  chatOAuthState,
  connectChat,
} from "../src/chat-connection.ts";
import {
  listWebhooks,
  removeDiscordWebhookUrl,
  setWebhookMention,
} from "../src/outgoing-webhook.ts";
import { PostgresStore } from "../src/postgres.ts";

function configure() {
  process.env.APP_ORIGIN = "https://luxagent.dev";
  process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
  process.env.SLACK_CLIENT_ID = "test-slack-id";
  process.env.SLACK_CLIENT_SECRET = "test-slack-secret";
  process.env.DISCORD_APPLICATION_ID = "123456789012345678";
  process.env.DISCORD_CLIENT_SECRET = "test-discord-secret";
}

test("chat authorization binds provider, owner, choice, and return state", () => {
  configure();
  for (const kind of ["slack", "discord"] as const) {
    const { url, cookie } = chatAuthorization("owner-a", kind, "me");
    const target = new URL(url);
    assert.equal(target.searchParams.get("response_type"), "code");
    if (kind === "slack")
      assert.equal(
        target.searchParams.get("scope"),
        "incoming-webhook,chat:write,channels:history,groups:history,app_mentions:read",
      );
    assert.equal(
      target.searchParams.get("redirect_uri"),
      `https://luxagent.dev/api/integrations/notifications/${kind}/callback`,
    );
    const state = target.searchParams.get("state")!;
    assert.deepEqual(chatOAuthState(cookie, "owner-a", kind, state), {
      choice: "me",
      agentId: undefined,
    });
    const agentId = randomUUID();
    const agentConnection = chatAuthorization(
      "owner-a",
      kind,
      "channel",
      agentId,
    );
    const agentState = new URL(agentConnection.url).searchParams.get("state")!;
    assert.deepEqual(
      chatOAuthState(agentConnection.cookie, "owner-a", kind, agentState),
      { choice: "channel", agentId },
    );
    assert.throws(() =>
      chatAuthorization("owner-a", kind, "me", "../settings"),
    );
    assert.throws(() => chatOAuthState(cookie, "owner-b", kind, state));
    assert.throws(() =>
      chatOAuthState(cookie, "owner-a", kind, state, "other-actor"),
    );
    assert.throws(() => chatOAuthState(cookie, "owner-a", kind, "wrong-state"));
    assert.throws(() =>
      chatOAuthState(
        cookie,
        "owner-a",
        kind === "slack" ? "discord" : "slack",
        state,
      ),
    );
  }
});

test("Discord webhook removal accepts absence and rejects other targets", async () => {
  const url = "https://discord.com/api/webhooks/123456789012345678/private";
  let calls = 0;
  const send: Parameters<typeof removeDiscordWebhookUrl>[1] = async (
    target,
    options,
  ) => {
    assert.equal(target, url);
    assert.equal(options.method, "DELETE");
    calls++;
    return { status: 404, headers: {}, bytes: Buffer.alloc(0), cookies: [] };
  };
  await removeDiscordWebhookUrl(url, send);
  assert.equal(calls, 1);
  await assert.rejects(() =>
    removeDiscordWebhookUrl("https://example.com/api/webhooks/1/private", send),
  );
  assert.equal(calls, 1);
});

test(
  "provider connection saves both channels and resolves a self mention",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    configure();
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_[a-z0-9_]+$/);
    const admin = new Pool({ connectionString: url });
    const schema = `chat_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    const isolated = new URL(url);
    isolated.searchParams.set("options", `-c search_path=${schema}`);
    const pool = new Pool({ connectionString: isolated.toString() });
    t.after(async () => {
      await pool.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    });
    const directory = new URL("../migrations/", import.meta.url);
    for (const file of (await readdir(directory))
      .filter((name) => name.endsWith(".sql"))
      .sort())
      await pool.query(await readFile(new URL(file, directory), "utf8"));
    const store = new PostgresStore(`chat-${randomUUID()}`, pool);
    await assert.rejects(
      connectChat(
        store,
        "slack",
        "slack-code",
        "me",
        async () =>
          new Response(
            JSON.stringify({
              ok: true,
              access_token: "xoxb-test-bot-token",
              scope: "incoming-webhook",
              team: { id: "T123", name: "Test workspace" },
              authed_user: { id: "U12345678" },
              incoming_webhook: {
                url: "https://hooks.slack.com/services/T123/B123/secret",
                channel: "#bugs",
                channel_id: "C12345678",
              },
            }),
            { status: 200 },
          ),
      ),
      /permissions for run threads/,
    );
    const slackFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          ok: true,
          access_token: "xoxb-test-bot-token",
          scope:
            "incoming-webhook,chat:write,channels:history,groups:history,app_mentions:read",
          team: { id: "T123", name: "Test workspace" },
          authed_user: { id: "U12345678" },
          incoming_webhook: {
            url: "https://hooks.slack.com/services/T123/B123/secret",
            channel: "#bugs",
            channel_id: "C12345678",
            configuration_url: "https://app.slack.com/services/B123",
          },
        }),
        { status: 200 },
      );
    await connectChat(store, "slack", "slack-code", "me", slackFetch);
    let statuses = await listWebhooks(store);
    assert.equal(statuses[0]?.channelName, "#bugs");
    assert.equal(statuses[0]?.mentionsMe, true);
    assert.equal(statuses[0]?.target, "hooks.slack.com");
    assert.equal(statuses[0]?.needsReconnect, undefined);
    await store.query(
      "UPDATE lux_webhooks SET slack_mentions_enabled=false WHERE owner=$1 AND kind='slack'",
      [store.owner],
    );
    assert.equal((await listWebhooks(store))[0]?.needsReconnect, true);
    await store.query(
      "UPDATE lux_webhooks SET slack_token_box=NULL WHERE owner=$1 AND kind='slack'",
      [store.owner],
    );
    assert.equal((await listWebhooks(store))[0]?.needsReconnect, true);
    assert.equal(JSON.stringify(statuses).includes("secret"), false);
    const calls: string[] = [];
    const discordFetch: typeof fetch = async (input) => {
      calls.push(String(input));
      return new Response(
        JSON.stringify(
          String(input).endsWith("/token")
            ? {
                access_token: "discord-access",
                webhook: {
                  url: "https://discord.com/api/webhooks/123456789012345678/secret",
                  channel_id: "987654321012345678",
                  guild_id: "111111111111111111",
                },
              }
            : { id: "222222222222222222" },
        ),
        { status: 200 },
      );
    };
    await connectChat(
      store,
      "discord",
      "discord-code",
      "channel",
      discordFetch,
    );
    assert.deepEqual(calls, [
      "https://discord.com/api/oauth2/token",
      "https://discord.com/api/users/@me",
    ]);
    statuses = await listWebhooks(store);
    assert.deepEqual(
      statuses.map((status) => status.kind),
      ["discord", "slack"],
    );
    assert.equal(statuses[0]?.mentionsMe, false);
    assert.equal(statuses[0]?.canMentionMe, true);
    assert.equal(
      (await setWebhookMention(store, { kind: "discord", mentionId: "self" }))
        .mentionId,
      "222222222222222222",
    );
    assert.equal(
      (await setWebhookMention(store, { kind: "slack", mentionId: null }))
        .mentionId,
      undefined,
    );
  },
);
