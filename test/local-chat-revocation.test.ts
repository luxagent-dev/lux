import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { executeChatCommand } from "../src/chat-commands.ts";
import { startChatFix } from "../src/chat-fix-action.ts";
import { prepareChatRun, startChatRun } from "../src/chat-run.ts";
import { agentSchema, projectSchema, UserError } from "../src/domain.ts";
import { localOwner, removePerson } from "../src/local-accounts.ts";
import { database, PostgresStore } from "../src/postgres.ts";

test(
  "local account removal revokes personal chat bindings and rejects stale bindings",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async () => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_[a-z0-9_]+$/);
    const admin = new Pool({ connectionString: url.href });
    const schema = "chat_revocation_" + randomUUID().replaceAll("-", "");
    await admin.query(`CREATE SCHEMA ${schema}`);
    url.searchParams.set("options", `-c search_path=${schema}`);
    process.env.DATABASE_URL = url.href;
    process.env.LUX_IDENTITY = "local";
    process.env.APP_ORIGIN = "https://lux.example.test";
    const pool = database();
    try {
      await migrate(pool);
      const person = randomUUID();
      const owner = localOwner(person);
      const store = new PostgresStore(owner);
      const workspace = `workspace:${randomUUID()}`;
      const slack = {
        kind: "slack" as const,
        userId: "U12345678",
        workspaceId: "T123",
        channelId: "C123",
        messageId: (Date.now() / 1000).toFixed(3),
        text: "agents",
      };
      const discord = {
        ...slack,
        kind: "discord" as const,
        userId: "222222222222222222",
        workspaceId: "111111111111111111",
        channelId: "333333333333333333",
      };
      const slackBinding = randomUUID();
      const discordBinding = randomUUID();
      const workspaceBinding = randomUUID();
      const bind = (
        id: string,
        account: string,
        input: typeof slack | typeof discord,
      ) =>
        pool.query(
          `INSERT INTO lux_webhooks
           (id,owner,kind,target_box,oauth_managed,connected_user_id,
            slack_team_id,slack_channel_id,slack_mentions_enabled,discord_guild_id,discord_channel_id,connected_actor)
           VALUES($1,$2,$3,'unused',true,$4,
                  CASE WHEN $3='slack' THEN $5 END,CASE WHEN $3='slack' THEN $6 END,$3='slack',
                  CASE WHEN $3='discord' THEN $5 END,CASE WHEN $3='discord' THEN $6 END,$2)`,
          [
            id,
            account,
            input.kind,
            input.userId,
            input.workspaceId,
            input.channelId,
          ],
        );
      const bindPersonalChat = async () => {
        await bind(slackBinding, owner, slack);
        await bind(discordBinding, owner, discord);
      };
      await pool.query(
        "INSERT INTO lux_local_people(id,email,sign_in_revision) VALUES($1,$2,$3)",
        [person, "member@example.test", randomUUID()],
      );
      await bindPersonalChat();
      await bind(workspaceBinding, workspace, { ...slack, channelId: "C456" });
      const project = await store.insert(
        "project",
        projectSchema.parse({ origin: "https://example.test" }),
      );
      const agent = await store.insert(
        "agent",
        agentSchema.parse({
          name: "Checkout",
          projectId: project.id,
          task: "Check the app",
        }),
      );
      const preview = await prepareChatRun(slack);
      assert.equal(preview.kind, "preview");
      assert.equal(preview.agent.id, agent.id);
      assert.deepEqual(await prepareChatRun(discord), preview);

      await removePerson(person);
      assert.deepEqual((await pool.query("SELECT id FROM lux_webhooks")).rows, [
        { id: workspaceBinding },
      ]);

      // Model bindings left by an older version that did not disconnect chat.
      await bindPersonalChat();
      const inactive = (error: unknown) =>
        error instanceof UserError &&
        error.status === 403 &&
        error.message === "Account access is disabled.";
      await assert.rejects(prepareChatRun(slack), inactive);
      await assert.rejects(
        executeChatCommand({ ...discord, text: "feed" }),
        inactive,
      );
      await assert.rejects(
        startChatRun(slack, undefined, agent.id, preview.agent.revision),
        inactive,
      );
      await assert.rejects(
        startChatFix({
          ...slack,
          webhookId: slackBinding,
          findingId: randomUUID(),
        }),
        inactive,
      );
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);
