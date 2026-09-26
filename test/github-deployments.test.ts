import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, randomBytes } from "node:crypto";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { Pool } from "pg";
import { PostgresStore } from "../src/postgres.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import {
  finishInstallation,
  installationAuthorization,
  installationStart,
  receiveGithubWebhook,
  saveDeploymentRule,
  deploymentSettings,
  verifyGithubWebhook,
} from "../src/github-deployments.ts";

test("GitHub installation is bound to the Lux user and a verified GitHub account", async () => {
  const originalFetch = globalThis.fetch;
  process.env.APP_ORIGIN = "https://luxagent.dev";
  process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
  process.env.GITHUB_APP_SLUG = "lux-test";
  process.env.GITHUB_APP_ID = "1234";
  process.env.GITHUB_APP_CLIENT_ID = "client-test";
  process.env.GITHUB_APP_CLIENT_SECRET = "secret-test";
  process.env.GITHUB_APP_WEBHOOK_SECRET = "webhook-test";
  process.env.GITHUB_APP_PRIVATE_KEY = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  })
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString();
  const { cookie, url } = installationStart("clerk:alice");
  const state = new URL(url).searchParams.get("state")!;
  assert.throws(() =>
    installationAuthorization(cookie, "clerk:bob", state, "12"),
  );
  assert.throws(() =>
    installationAuthorization(cookie, "clerk:alice", "wrong", "12"),
  );
  const next = installationAuthorization(cookie, "clerk:alice", state, "12");
  assert.equal(new URL(next.url).searchParams.get("state"), state);
  const queries: unknown[][] = [];
  const store = new PostgresStore("clerk:alice", {
    query: async (_sql: string, values: unknown[]) => {
      queries.push(values);
      return { rows: [], rowCount: 1 };
    },
  } as unknown as Pool);
  let userHasInstallation = false;
  globalThis.fetch = async (input) => {
    const target = String(input);
    if (target.endsWith("/login/oauth/access_token"))
      return Response.json({ access_token: "user-token" });
    if (target.includes("/user/installations?"))
      return Response.json({
        installations: userHasInstallation ? [{ id: 12 }] : [],
      });
    if (target.endsWith("/app/installations/12"))
      return Response.json({
        account: { login: "example" },
        suspended_at: null,
      });
    throw new Error(`Unexpected GitHub request: ${target}`);
  };
  try {
    await assert.rejects(
      () => finishInstallation(store, next.cookie, state, "code"),
      /cannot use this installation/,
    );
    assert.equal(queries.length, 0);
    userHasInstallation = true;
    await finishInstallation(store, next.cookie, state, "code");
    assert.deepEqual(queries[0], ["clerk:alice", 12, "example"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test(
  "deployment rules require repository access, keep account ownership, and deduplicate events",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_[a-z0-9_]+$/);
    const admin = new Pool({ connectionString: url });
    const schema = `github_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    const isolated = new URL(url);
    isolated.searchParams.set("options", `-c search_path=${schema}`);
    const pool = new Pool({ connectionString: isolated.toString() });
    t.after(async () => {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    });
    const migrations = new URL("../migrations/", import.meta.url);
    for (const file of (await readdir(migrations))
      .filter((name) => name.endsWith(".sql"))
      .sort())
      await pool.query(await readFile(new URL(file, migrations), "utf8"));
    const owner = `clerk:${randomUUID()}`;
    const store = new PostgresStore(owner, pool);
    const other = new PostgresStore(`clerk:${randomUUID()}`, pool);
    const project = await store.insert(
      "project",
      projectSchema.parse({ name: "Site", origin: "https://example.test" }),
    );
    const agent = await store.insert(
      "agent",
      agentSchema.parse({
        projectId: project.id,
        name: "Site check",
        task: "Check the site.",
        maxCostCents: 500,
      }),
    );
    await pool.query(
      "INSERT INTO lux_github_installations(owner,installation_id,account_login) VALUES($1,12,'example')",
      [owner],
    );
    const originalFetch = globalThis.fetch;
    const oldFlyApp = process.env.FLY_APP;
    process.env.FLY_APP = "";
    globalThis.fetch = async (input) => {
      const target = String(input);
      if (target.endsWith("/app/installations/12/access_tokens"))
        return Response.json({ token: "install-token" });
      if (target.endsWith("/repos/example/site"))
        return Response.json({ id: 34, full_name: "example/site" });
      throw new Error(`Unexpected GitHub request: ${target}`);
    };
    try {
      await assert.rejects(
        () =>
          saveDeploymentRule(other, {
            installationId: 12,
            repositoryId: 34,
            repositoryName: "example/site",
            agentId: agent.id,
          }),
        /not found|Connect this GitHub installation/,
      );
      await saveDeploymentRule(store, {
        installationId: 12,
        repositoryId: 34,
        repositoryName: "example/site",
        agentId: agent.id,
      });
      const rules = (await deploymentSettings(store)).rules;
      assert.equal(rules.length, 1);
      assert.equal((await deploymentSettings(other)).rules.length, 0);
      const event = {
        installation: { id: 12 },
        repository: { id: 34 },
        deployment: { id: 56, environment: "Production" },
        deployment_status: { id: 78, state: "success" },
      };
      const receiver = new PostgresStore("__github__", pool);
      await receiveGithubWebhook(receiver, "deployment_status", event);
      await receiveGithubWebhook(receiver, "deployment_status", event);
      const recorded = await pool.query(
        "SELECT result,reason FROM lux_deployment_events",
      );
      assert.equal(recorded.rowCount, 1);
      assert.equal(recorded.rows[0].result, "skipped");
      for (let deployment = 1; deployment <= 5; deployment++)
        await pool.query(
          "INSERT INTO lux_deployment_events(rule_id,deployment_id,status_id,result) VALUES($1,$2,$2,'queued')",
          [rules[0].id, deployment],
        );
      await receiveGithubWebhook(receiver, "deployment_status", {
        ...event,
        deployment: { id: 57, environment: "Production" },
      });
      const capped = await pool.query(
        "SELECT result,reason FROM lux_deployment_events WHERE deployment_id=57",
      );
      assert.equal(capped.rows[0].result, "skipped");
      assert.equal(
        capped.rows[0].reason,
        "Daily deployment run limit reached.",
      );
      assert.equal((await store.list("run")).length, 0);
    } finally {
      globalThis.fetch = originalFetch;
      if (oldFlyApp === undefined) delete process.env.FLY_APP;
      else process.env.FLY_APP = oldFlyApp;
    }
  },
);

test("GitHub webhooks require a valid signature and successful production status", async () => {
  process.env.GITHUB_APP_WEBHOOK_SECRET = "test-secret";
  const body = Buffer.from('{"ok":true}');
  const signature = `sha256=${createHmac("sha256", "test-secret").update(body).digest("hex")}`;
  assert(verifyGithubWebhook(body, signature));
  assert(!verifyGithubWebhook(Buffer.from('{"ok":false}'), signature));
  assert(!verifyGithubWebhook(body, null));
  const statements: string[] = [];
  const store = {
    query: async (sql: string) => {
      statements.push(sql);
      return { rows: [] };
    },
  } as unknown as PostgresStore;
  const event = {
    installation: { id: 12 },
    repository: { id: 34 },
    deployment: { id: 56, environment: "Production" },
    deployment_status: { id: 78, state: "pending" },
  };
  await receiveGithubWebhook(store, "deployment_status", event);
  assert.equal(statements.length, 0);
  await receiveGithubWebhook(store, "deployment_status", {
    ...event,
    deployment_status: { id: 79, state: "success" },
  });
  assert.equal(statements.length, 1);
});
