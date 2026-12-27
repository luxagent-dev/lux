import { sessionRequest } from "../src/customer-requests.ts";
// Deletion must retain the access needed for uncertain cleanup, revoke customer
// access immediately, and purge credentials only after all cleanup is confirmed.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import {
  requestAccountDeletion,
  eraseDeletedAccountKey,
} from "../src/account-openai.ts";
import { dispatchVanilla } from "../src/vanilla.ts";
import { hostedAPI, csrf } from "../src/hosted-api.ts";
import { saveConnectedWebhook } from "../src/outgoing-webhook.ts";
import { seal } from "../src/secrets.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { Runner } from "../src/runner.ts";
import { AgentsAPI } from "../src/provider.ts";

test(
  "deleted-account cleanup retains uncertainty then erases every usable credential",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_/);
    const admin = new Pool({ connectionString: url.toString() });
    const schema = `deleted_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    url.searchParams.set("options", `-c search_path=${schema}`);
    Object.assign(process.env, {
      DATABASE_URL: url.toString(),
      APP_ORIGIN: "https://lux.test",
      LUX_TEST_TRANSPORT: "1",
      LUX_RUNTIME: "hosted",
      LUX_HOSTED_ANTHROPIC_API_KEY: "",
      LUX_CSRF_SECRET: "deleted-account",
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    });
    const pool = database(),
      store = new PostgresStore(
        `clerk:user_deleted_${randomUUID().replaceAll("-", "")}`,
      );
    const api = new AgentsAPI("sk-test-never-real");
    let unavailable = true,
      deletes = 0;
    t.mock.method(
      globalThis,
      "fetch",
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const request = new Request(input, init);
        assert.equal(new URL(request.url).hostname, "api.openai.com");
        if (unavailable)
          return Response.json(
            { error: { message: "Unavailable", type: "permission_error" } },
            { status: 403 },
          );
        if (
          /\/(turns|traces|artifacts|items)$/.test(
            new URL(request.url).pathname,
          )
        )
          return Response.json({ data: [], has_more: false });
        if (request.method === "DELETE") deletes++;
        return Response.json({
          id: "deleted-account-session",
          status: "idle",
          usage: null,
        });
      },
    );
    try {
      await migrate(pool);
      const keyless = new PostgresStore(
        `clerk:user_keyless_${randomUUID().replaceAll("-", "")}`,
      );
      const keylessProject = await keyless.insert(
        "project",
        projectSchema.parse({
          origin: "https://target.example.test",
        }),
      );
      const keylessAgent = await keyless.insert(
        "agent",
        agentSchema.parse({
          projectId: keylessProject.id,
          mode: "vanilla",
          maxMinutes: 1,
        }),
      );
      // Import a queued allocation left by older deletion behavior without a key.
      const keylessRun = await keyless.insert("run", {
        agentId: keylessAgent.id,
        snapshot: { project: keylessProject, agent: keylessAgent },
        state: "queued",
        phase: "explore",
        verifierSessionIds: [],
        actions: 0,
        deadline: Date.now() + 60000,
        cleanPasses: 0,
        discoveryVersion: 1,
      });
      await requestAccountDeletion(keyless);
      await dispatchVanilla(5, false);
      assert.equal(
        (await keyless.get("run", keylessRun.id)).state,
        "stopped",
        "A never-started deleted run must finish without a provider key",
      );

      await store.query(
        "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
        [store.owner, seal("sk-test-cleanup", `${store.owner}:openai`)],
      );
      const project = await store.insert(
        "project",
        projectSchema.parse({
          origin: "https://target.example.test",
        }),
      );
      const agent = await store.insert(
        "agent",
        agentSchema.parse({
          projectId: project.id,
          mode: "vanilla",
          maxMinutes: 1,
        }),
      );
      const run = await new Runner(store).startRun(agent.id);
      await store.update("run", run.id, {
        state: "running",
        sessionId: "deleted-account-session",
        explorerSessionId: "deleted-account-session",
        sessionAttempt: randomUUID(),
      });
      await store.query(
        "INSERT INTO lux_sessions(session_id,run_id,owner) VALUES('deleted-account-session',$1,$2)",
        [run.id, store.owner],
      );
      await store.query(
        "INSERT INTO lux_commands(id,owner,run_id,command,message,state) VALUES($1,$3,$4,'message','private message','done'),($2,$3,$4,'message','unsent message','pending')",
        [randomUUID(), randomUUID(), store.owner, run.id],
      );
      await store.query(
        "INSERT INTO lux_secrets(owner,project_id,name,value) VALUES($1,$2,'login',$3)",
        [
          store.owner,
          project.id,
          seal(
            JSON.stringify({
              username: "test@example.test",
              password: "private-login",
            }),
            `${store.owner}:${project.id}:login`,
          ),
        ],
      );
      await store.query(
        "INSERT INTO lux_github_installations(owner,installation_id,account_login,github_user_id,access_box,refresh_box) VALUES($1,123,'fixture',456,'encrypted-access','encrypted-refresh')",
        [store.owner],
      );
      let entered!: () => void, release!: () => void;
      const waiting = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const continued = new Promise<void>((resolve) => {
        release = resolve;
      });
      const lateMutation = sessionRequest(
        new Request(`https://lux.test/api/projects/${project.id}/api-tokens`, {
          method: "PUT",
          headers: {
            origin: "https://lux.test",
            "content-type": "application/json",
            "x-lux-csrf": csrf(store.owner),
          },
          body: JSON.stringify({
            name: "Late token",
            value: "late-secret",
            hosts: ["target.example.test"],
          }),
        }),
        store.owner,
        async (request, customerStore) => {
          entered();
          await continued;
          return hostedAPI(request, store.owner, undefined, customerStore);
        },
      );
      await waiting;
      await store.query(
        "INSERT INTO lux_jira_creations(owner,finding_id,site_url,project_key,state) VALUES($1,$2,'https://example.atlassian.net','FW','uncertain')",
        [store.owner, randomUUID()],
      );
      await requestAccountDeletion(store);
      release();
      await assert.rejects(lateMutation, /Account is deleted/);
      assert.equal(
        (
          await store.query("SELECT 1 FROM lux_commands WHERE owner=$1", [
            store.owner,
          ])
        ).rowCount,
        0,
        "Deletion removes the messages the account sent to its runs",
      );
      assert.equal((await store.get("run", run.id)).state, "stopping");
      await dispatchVanilla(5, false, api);
      await eraseDeletedAccountKey(store);
      assert(
        (
          await store.query(
            "SELECT value FROM lux_openai_keys WHERE owner=$1",
            [store.owner],
          )
        ).rows[0].value,
      );
      assert.equal(
        (
          await store.query("SELECT 1 FROM lux_secrets WHERE owner=$1", [
            store.owner,
          ])
        ).rowCount,
        1,
      );
      const staleBrowserRequest = () =>
        sessionRequest(
          new Request("https://lux.test/api/state", {
            headers: {
              origin: "https://lux.test",
              "x-lux-csrf": csrf(store.owner),
            },
          }),
          store.owner,
          (request) => hostedAPI(request, store.owner, undefined, store),
        );
      await assert.rejects(staleBrowserRequest, /Account is deleted/);
      await assert.rejects(
        saveConnectedWebhook(
          store,
          "slack",
          "https://hooks.slack.com/services/T123/B123/secret",
          {
            channelName: "Fixture",
            workspaceName: "Fixture",
            connectedUserId: "U12345678",
            mentionMe: false,
            teamId: "T123",
            channelId: "C123",
            botToken: "xoxb-test",
          },
        ),
        /Account is deleted/,
      );
      unavailable = false;
      await dispatchVanilla(5, false, api);
      assert.equal((await store.get("run", run.id)).state, "stopped");
      assert.equal(deletes, 1);
      // Target cleanup uncertainty independently retains saved access.
      const resource = await store.insert("resource", {
        runId: run.id,
        label: "Unverified address",
        method: "DELETE",
        url: "/addresses/fixture",
        verifyUrl: "/addresses/fixture",
        absentStatus: 404,
        identity: "explorer",
        contextId: "fixture",
        phase: "explore",
        state: "pending",
      });
      await eraseDeletedAccountKey(store);
      assert.equal(
        (
          await store.query("SELECT 1 FROM lux_secrets WHERE owner=$1", [
            store.owner,
          ])
        ).rowCount,
        1,
      );
      // This fixture supplies the external absence acknowledgement; the real
      // target action and verification path are checked by native-browser.test.ts.
      await store.update("resource", resource.id, { state: "complete" });
      await store.update("run", run.id, { uncertainWrite: true });
      await eraseDeletedAccountKey(store);
      assert.equal(
        (
          await store.query("SELECT 1 FROM lux_secrets WHERE owner=$1", [
            store.owner,
          ])
        ).rowCount,
        1,
        "An unresolved target write retains cleanup access even after compute is closed",
      );
      await store.update("run", run.id, { uncertainWrite: false });

      await eraseDeletedAccountKey(store);
      await eraseDeletedAccountKey(store);
      await requestAccountDeletion(store);
      assert.equal(
        (
          await store.query(
            "SELECT value FROM lux_openai_keys WHERE owner=$1",
            [store.owner],
          )
        ).rows[0].value,
        null,
      );
      for (const table of [
        "lux_secrets",
        "lux_github_installations",
        "lux_webhooks",
        "lux_linear_connections",
        "lux_jira_creations",
      ])
        assert.equal(
          (
            await store.query(`SELECT 1 FROM ${table} WHERE owner=$1`, [
              store.owner,
            ])
          ).rowCount,
          0,
          table,
        );
      assert.equal((await store.get("run", run.id)).state, "stopped");
      await assert.rejects(staleBrowserRequest, /Account is deleted/);
      await mkdir("test-results/readiness-f04-purge", { recursive: true });
      await writeFile(
        "test-results/readiness-f04-purge/receipt.json",
        JSON.stringify(
          {
            passed: true,
            providerFailureRetainsAccess: true,
            browserRevoked: true,
            lateCallbackRejected: true,
            sessionDeletedOnce: true,
            uncertainTargetRetainsAccess: true,
            credentialsErasedAfterConfirmation: true,
            historyRetained: true,
          },
          null,
          2,
        ),
      );
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);
