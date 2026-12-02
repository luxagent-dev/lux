// Failure cases: another channel/member acquires account access, disabled
// mentions still execute, surfaces disagree, or a retried write runs twice.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { saveConnectedWebhook } from "../src/outgoing-webhook.ts";
import { Runner } from "../src/runner.ts";
import { executeChatCommand } from "../src/chat-commands.ts";

test(
  "connected chat commands share the public contract and isolate the channel",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async () => {
    const source = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(source).pathname, /^\/lux_test_[a-z0-9_]+$/);
    const admin = new Pool({ connectionString: source });
    const schema = `commands_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    const url = new URL(source);
    url.searchParams.set("options", `-c search_path=${schema}`);
    process.env.DATABASE_URL = url.toString();
    process.env.APP_ORIGIN = "https://luxagent.dev";
    process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    const pool = database();
    try {
      await migrate(pool);
      const store = new PostgresStore(`chat-${randomUUID()}`);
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
      await pool.query(
        "UPDATE lux_webhooks SET slack_mentions_enabled=true WHERE owner=$1",
        [store.owner],
      );
      const input = {
        kind: "slack" as const,
        userId: "U12345678",
        workspaceId: "T123",
        channelId: "C123",
        messageId: "123.456",
        text: "feed",
      };
      assert.equal(
        (await executeChatCommand(input)).text,
        "No suggested fixes yet.",
      );
      await assert.rejects(
        executeChatCommand({ ...input, channelId: "other" }),
        /Connect this channel/,
      );
      await assert.rejects(
        executeChatCommand({ ...input, userId: "other" }),
        /Connect this channel/,
      );
      const create = {
        ...input,
        text: "create https://example.com | Checkout | Test checkout.",
      };
      await executeChatCommand(create);
      await executeChatCommand(create);
      assert.equal((await store.list("agent")).length, 1);
      assert.equal((await store.list("project")).length, 1);
      const project = (await store.list("project"))[0]!;
      const agent = (await store.list("agent"))[0]!;
      await assert.rejects(
        executeChatCommand({
          ...input,
          messageId: "unavailable-execution",
          text: `configure ${agent.id} {"model":"gpt-6-luna","execution":"local_worker"}`,
        }),
        /Hosted sandbox/,
      );
      await executeChatCommand({
        ...input,
        messageId: "execution-settings",
        text: `configure ${agent.id} {"model":"gpt-6-luna","execution":"openai_hosted"}`,
      });
      assert.equal((await store.get("agent", agent.id)).model, "gpt-6-luna");
      assert.equal(
        (await store.get("agent", agent.id)).execution,
        "openai_hosted",
      );
      await saveConnectedWebhook(
        store,
        "discord",
        "https://discord.com/api/webhooks/123456789012345678/secret",
        {
          channelName: "Test channel",
          workspaceName: "Test server",
          connectedUserId: "222222222222222222",
          channelId: "333333333333333333",
          guildId: "111111111111111111",
          mentionMe: false,
        },
      );
      const configured = await executeChatCommand({
        kind: "discord",
        userId: "222222222222222222",
        channelId: "333333333333333333",
        workspaceId: "111111111111111111",
        messageId: "discord-execution-settings",
        text: `configure ${agent.id} {"model":"gpt-6-luna","execution":"openai_hosted"}`,
      });
      assert.equal(
        (await store.get("agent", agent.id)).execution,
        "openai_hosted",
      );
      assert.equal((await store.get("agent", agent.id)).model, "gpt-6-luna");
      assert.match(configured.text, /GPT-6 Luna/);
      assert.match(configured.text, /Hosted sandbox/);
      const instructions = "x".repeat(12000);
      await executeChatCommand({
        ...input,
        messageId: "long-instructions",
        text: `configure ${agent.id} ${JSON.stringify({ systemPrompt: instructions })}`,
      });
      assert.equal(
        (await store.get("agent", agent.id)).systemPrompt,
        instructions,
      );
      assert.match(
        (await executeChatCommand({ ...input, text: `agent ${agent.id}` }))
          .text,
        /https:\/\/example.com/,
      );
      for (let i = 0; i < 27; i++)
        await store.insert("agent", { ...agent, name: `Page agent ${i}` });
      const page = await executeChatCommand({ ...input, text: "agents 1" });
      assert(
        page.text.includes(
          (page.card as { agents: { id: string }[] }).agents[0]!.id,
        ),
      );
      const run = await new Runner(store).startRun(agent.id);
      for (let i = 0; i < 3; i++)
        await store.insert("finding", {
          projectId: project.id,
          runId: run.id,
          title: `Finding ${i}`,
          surface: "https://example.com",
          impact: "@everyone ".repeat(400),
          suggestedFix: "Concrete repair ".repeat(250),
          expected: "Saved",
          actual: "Lost",
          steps: "Save and reload",
          basis: "Observed",
          severity: "medium",
          status: "suspected",
          evidenceIds: [randomUUID()],
          fingerprint: `long-${i}`,
        });
      const feed = await executeChatCommand(input);
      assert(feed.text.length <= 1900);
      assert(!feed.text.includes("@everyone"));
      await pool.query(
        "UPDATE lux_webhooks SET slack_mentions_enabled=false WHERE owner=$1",
        [store.owner],
      );
      await assert.rejects(executeChatCommand(input), /Connect this channel/);
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);
