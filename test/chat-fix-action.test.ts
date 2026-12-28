import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { Pool } from "pg";
import { startChatFix } from "../src/chat-fix-action.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { saveConnectedWebhook } from "../src/outgoing-webhook.ts";

test(
  "chat actions require the connected person, channel, and source webhook",
  {
    skip: !process.env.LUX_TEST_DATABASE_URL,
  },
  async () => {
    const source = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(source).pathname, /^\/lux_test_[a-z0-9_]+$/);
    const admin = new Pool({ connectionString: source });
    const schema = `chat_action_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    const url = new URL(source);
    url.searchParams.set("options", `-c search_path=${schema}`);
    process.env.DATABASE_URL = url.toString();
    process.env.APP_ORIGIN = "https://luxagent.dev";
    process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    const pool = database();
    try {
      const directory = new URL("../migrations/", import.meta.url);
      for (const file of (await readdir(directory))
        .filter((name) => name.endsWith(".sql"))
        .sort())
        await pool.query(await readFile(new URL(file, directory), "utf8"));
      const store = new PostgresStore(`chat-${randomUUID()}`, pool);
      await saveConnectedWebhook(
        store,
        "slack",
        "https://hooks.slack.com/services/T123/B123/secret",
        {
          channelName: "#bugs",
          workspaceName: "Team",
          connectedUserId: "U12345678",
          teamId: "T123",
          channelId: "C123",
          botToken: "xoxb-test-token",
          mentionMe: false,
        },
      );
      await saveConnectedWebhook(
        store,
        "discord",
        "https://discord.com/api/webhooks/123456789012345678/secret",
        {
          channelName: "Channel 333333333333333333",
          workspaceName: "Server 222222222222222222",
          connectedUserId: "111111111111111111",
          guildId: "222222222222222222",
          channelId: "333333333333333333",
          mentionMe: false,
        },
      );
      const rows = (
        await store.query("SELECT id,kind FROM lux_webhooks WHERE owner=$1", [
          store.owner,
        ])
      ).rows as {
        id: string;
        kind: "slack" | "discord";
      }[];
      const findingId = randomUUID();
      const slack = {
        kind: "slack" as const,
        webhookId: rows.find((row) => row.kind === "slack")!.id,
        findingId,
        userId: "U12345678",
        workspaceId: "T123",
        channelId: "C123",
        messageId: "123.456",
      };
      await assert.rejects(
        startChatFix({ ...slack, userId: "U87654321" }),
        /Only the person/,
      );
      await assert.rejects(
        startChatFix({ ...slack, channelId: "C456" }),
        /Only the person/,
      );
      const discord = {
        kind: "discord" as const,
        webhookId: rows.find((row) => row.kind === "discord")!.id,
        findingId,
        userId: "111111111111111111",
        workspaceId: "222222222222222222",
        channelId: "333333333333333333",
        messageId: "444444444444444444",
        sourceWebhookId: "123456789012345678",
      };
      await store.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'finding',$2,$3)",
        [
          store.owner,
          findingId,
          JSON.stringify({ id: findingId, status: "confirmed" }),
        ],
      );
      const slug = (
        await store.query("SELECT lux_workspace_slug($1) AS slug", [
          store.owner,
        ])
      ).rows[0].slug;
      assert.equal(
        await startChatFix(discord, true),
        `https://luxagent.dev/${slug}/finding/PER-1`,
      );
      assert.equal((await store.list("run")).length, 0);
      await assert.rejects(
        startChatFix({ ...discord, sourceWebhookId: "999999999999999999" }),
        /did not come/,
      );
      await assert.rejects(
        startChatFix({ ...discord, userId: "999999999999999999" }),
        /Only the person/,
      );
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);
