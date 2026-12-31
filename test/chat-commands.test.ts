// Failure cases: another channel/member acquires account access, disabled
// mentions still execute, surfaces disagree, or a retried write runs twice.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { listWebhooks, saveConnectedWebhook } from "../src/outgoing-webhook.ts";
import { withCustomerOperation } from "../src/account-status.ts";
import { startQueuedRun } from "../src/run-admission.ts";
import { Runner } from "../src/runner.ts";
import { prepareChatRun, startChatRun } from "../src/chat-run.ts";
import { createWorkspaceAutomation } from "../src/service-accounts.ts";
import { withWorkspaceRequest } from "../src/workspace-request.ts";
import { defaultWorkspacePolicy } from "../src/workspace-policy-inputs.ts";
import { chatAPI, executeChatCommand } from "../src/chat-commands.ts";
import { writeProviderKey } from "../src/provider-key-storage.ts";
import { createAgentModalOptions } from "../src/discord-forms.ts";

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
      const personal = {
        channelName: "#bugs",
        workspaceName: "Team",
        connectedUserId: "U12345678",
        teamId: "T123",
        channelId: "C123",
        botToken: "xoxb-test-token",
        mentionMe: false,
      };
      await saveConnectedWebhook(
        store,
        "slack",
        "https://hooks.slack.com/services/T123/B123/secret",
        personal,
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
      // Someone's own account keeps the commands that change its settings.
      await saveConnectedWebhook(
        store,
        "slack",
        "https://hooks.slack.com/services/T123/B123/secret",
        personal,
      );
      for (const text of ["limits 2 50", "keys", "default-model gpt-6-luna"])
        await executeChatCommand({ ...input, text, messageId: randomUUID() });
      await store.transaction(async () => {
        for (const id of ["default", "acme"])
          await writeProviderKey(store, "anthropic", id, `fixture-${id}`);
      });
      await executeChatCommand({
        ...input,
        text: "default-key anthropic acme",
        messageId: randomUUID(),
      });
      // The Discord create form opens with these choices and saves an agent.
      const { api } = await chatAPI(input);
      const options = await createAgentModalOptions(api);
      assert.equal(options?.defaultModel, "gpt-6-luna");
      assert.deepEqual(
        options.keys.filter((key) => key.isDefault).map((key) => key.id),
        ["acme"],
      );
      const agents = (await store.list("agent")).length;
      await executeChatCommand({
        ...input,
        text: 'create-form {"url":"https://form.example","instructions":"Check it"}',
        messageId: randomUUID(),
      });
      assert.equal((await store.list("agent")).length, agents + 1);
      // The previous version, still running during an upgrade, saves no name.
      // Only the account owner can connect a personal channel, so it still works.
      await store.query(
        "UPDATE lux_webhooks SET connected_actor=NULL WHERE owner=$1",
        [store.owner],
      );
      await executeChatCommand({ ...input, messageId: randomUUID() });
      const [own] = await listWebhooks(store);
      assert.equal(own!.commandsStopped, undefined);
      assert.equal(own!.needsReconnect, undefined);

      const company = new PostgresStore(`workspace:${randomUUID()}`);
      const actor = `clerk:${randomUUID()}`;
      await company.query(
        "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Company',$2)",
        [company.owner, actor],
      );
      await company.query(
        "INSERT INTO lux_workspace_members(id,owner,actor,role) VALUES($1,$2,$3,'admin')",
        [randomUUID(), company.owner, actor],
      );
      await createWorkspaceAutomation(company, company.owner, actor);
      await withWorkspaceRequest(
        new Request(
          "https://luxagent.dev/api/integrations/notifications/slack/callback",
          {
            headers: { "x-lux-workspace": company.owner },
          },
        ),
        actor,
        undefined,
        // As the callback route does, so the connection is audited.
        () =>
          withCustomerOperation(async () =>
            saveConnectedWebhook(
              company,
              "slack",
              "https://hooks.slack.com/services/T456/B123/secret",
              {
                channelName: "#bugs",
                workspaceName: "Company",
                connectedUserId: input.userId,
                teamId: "T456",
                channelId: input.channelId,
                botToken: "xoxb-test-token",
                mentionMe: false,
              },
            ),
          ),
      );
      const connection = async () =>
        (
          await company.query(
            "SELECT connected_actor FROM lux_webhooks WHERE owner=$1",
            [company.owner],
          )
        ).rows[0].connected_actor;
      // Upgrading finds who made an existing connection in the audit log.
      const upgrade = async () => {
        await company.query(
          "UPDATE lux_webhooks SET connected_actor=NULL WHERE owner=$1",
          [company.owner],
        );
        await pool.query(
          await readFile("migrations/092_chat_connection_actor.sql", "utf8"),
        );
        return connection();
      };
      assert.equal(await connection(), actor);
      assert.equal(await upgrade(), actor);
      assert.equal((await listWebhooks(company))[0]?.needsReconnect, undefined);
      // Two people at that moment, or none, leaves it for a reconnect.
      const copy = `INSERT INTO lux_workspace_audit(owner,actor,action,outcome,created_at)
        SELECT owner,$2,action,outcome,created_at FROM lux_workspace_audit WHERE owner=$1 AND action='GET /unknown' LIMIT 1`;
      await company.query(copy, [company.owner, "clerk:someone-else"]);
      assert.equal(await upgrade(), null);
      const stopped = async () => {
        const status = (await listWebhooks(company))[0]!;
        return [status.commandsStopped, status.needsReconnect];
      };
      assert.deepEqual(await stopped(), ["unknown", true]);
      await company.query(
        "DELETE FROM lux_workspace_audit WHERE owner=$1 AND actor='clerk:someone-else'",
        [company.owner],
      );
      assert.equal(await upgrade(), actor);
      const companyInput = {
        ...input,
        workspaceId: "T456",
        messageId: String(Date.now() / 1000),
      };
      const previewInput = { ...companyInput, text: "agents" };
      await company.query(
        "UPDATE lux_workspace_members SET role='operator' WHERE owner=$1 AND actor=$2",
        [company.owner, actor],
      );
      await executeChatCommand({ ...companyInput, text: create.text });
      const preview = await prepareChatRun(previewInput);
      assert.equal(preview.kind, "preview");
      if (preview.kind !== "preview") throw new Error("Expected a preview.");
      const { id, revision } = preview.agent;
      const start = () => startChatRun(companyInput, undefined, id, revision);
      await company.query(
        "INSERT INTO lux_workspace_policies(owner,policy) VALUES($1,$2)",
        [
          company.owner,
          {
            ...defaultWorkspacePolicy,
            spendingRoles: ["admin"],
            exportRoles: ["admin"],
          },
        ],
      );
      await assert.rejects(start(), /authorize spending/);
      const companyApi = (await chatAPI(companyInput)).api;
      const report = `/findings/${randomUUID()}/report`;
      for (const path of [report, `${report}/`]) {
        await assert.rejects(
          companyApi.request(path),
          /policy does not permit.*export evidence/i,
        );
      }
      await company.query(
        "UPDATE lux_workspace_members SET role='viewer' WHERE owner=$1 AND actor=$2",
        [company.owner, actor],
      );
      assert.equal((await prepareChatRun(previewInput)).kind, "preview");
      await assert.rejects(
        executeChatCommand({
          ...companyInput,
          text: `configure ${id} {"model":"gpt-6-luna"}`,
        }),
        /role does not permit/,
      );
      await assert.rejects(start(), /role does not permit/);
      await company.query(
        "UPDATE lux_workspace_members SET revoked_at=now() WHERE owner=$1 AND actor=$2",
        [company.owner, actor],
      );
      await assert.rejects(
        executeChatCommand(companyInput),
        /do not have access/,
      );
      await assert.rejects(prepareChatRun(previewInput), /do not have access/);
      await assert.rejects(start(), /do not have access/);
      assert.deepEqual(await stopped(), ["left", true]);
      await company.query(
        "UPDATE lux_workspace_members SET revoked_at=NULL WHERE owner=$1 AND actor=$2",
        [company.owner, actor],
      );
      assert.deepEqual(await stopped(), [undefined, undefined]);
      await company.query(
        "UPDATE lux_workspace_members SET role='billing' WHERE owner=$1 AND actor=$2",
        [company.owner, actor],
      );
      await assert.rejects(
        executeChatCommand(companyInput),
        /role does not permit/,
      );
      assert.deepEqual(await stopped(), ["billing", true]);
      await company.query(
        "UPDATE lux_workspace_members SET role='viewer' WHERE owner=$1 AND actor=$2",
        [company.owner, actor],
      );
      assert.deepEqual(await stopped(), [undefined, undefined]);
      // Neither a sign-in nor a service account helps in chat, so say so.
      await company.query(
        "INSERT INTO lux_workspace_sso(owner,organization_id,connection_id,revision,required_since) VALUES($1,$2,$2,$3,now())",
        [company.owner, randomUUID(), randomUUID()],
      );
      await assert.rejects(
        executeChatCommand(companyInput),
        /Chat commands aren't available for this workspace/,
      );
      await assert.rejects(start(), /Chat commands aren't available/);
      assert.deepEqual(await stopped(), ["sso", undefined]);
      await company.query("DELETE FROM lux_workspace_sso WHERE owner=$1", [
        company.owner,
      ]);
      await company.query(
        "INSERT INTO lux_openai_keys(owner,deleted_at) VALUES($1,now())",
        [actor],
      );
      await assert.rejects(
        executeChatCommand(companyInput),
        /Account is deleted/,
      );
      await company.query(
        "UPDATE lux_webhooks SET connected_actor=NULL WHERE owner=$1",
        [company.owner],
      );
      await assert.rejects(
        prepareChatRun(previewInput),
        /Reconnect this channel/,
      );
      // Pending chat starts created before actor binding must be requested again.
      await company.query(
        `INSERT INTO lux_run_admissions(id,owner,agent_id,request,authority,agent_revision,reason)
         VALUES($1,$2,$3,$4,$5,'legacy',$6)`,
        [
          randomUUID(),
          company.owner,
          id,
          { source: "slack" },
          { actor: "service:legacy", delegatedScopes: ["run"] },
          { kind: "scope" },
        ],
      );
      await startQueuedRun(company, id);
      assert.match(
        (await company.get("agent", id)).queuedStartError || "",
        /chat connection.+unavailable/,
      );
      assert.equal((await company.list("run")).length, 0);
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);
