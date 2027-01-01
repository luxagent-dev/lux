import { fixesPageFromQuery } from "../src/github-fixes.ts";
import { githubSuccess } from "../src/github-success.ts";
import { UserError } from "../src/user-error.ts";
import {
  ConnectionRestart,
  connectionReturn,
  connectionDestination,
} from "../src/integration-workspace.ts";
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, randomBytes } from "node:crypto";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { Pool } from "pg";
import { PostgresStore } from "../src/postgres.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import {
  changeDeploymentRule,
  finishInstallation,
  githubReturnDestination,
  installationAuthorization,
  installationRepositories,
  installationStart,
  receiveGithubWebhook,
  saveDeploymentRule,
  deploymentSettings,
  verifyGithubWebhook,
} from "../src/github-deployments.ts";
import { seal } from "../src/secrets.ts";
import { missingServices } from "../src/hosted-runs.ts";
import { reviewGithub } from "../src/reviews.ts";

const initialEnvironment = { ...process.env };
const initialFetch = globalThis.fetch;
beforeEach(() => {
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
});
afterEach(() => {
  for (const name of Object.keys(process.env)) {
    if (!(name in initialEnvironment)) delete process.env[name];
  }
  Object.assign(process.env, initialEnvironment);
  globalThis.fetch = initialFetch;
});

test("GitHub installation is bound to the Lux user and a verified GitHub account", async () => {
  const originalFetch = globalThis.fetch;
  const actor = "clerk:alice";
  const agentId = randomUUID();
  const { cookie, url } = installationStart(actor, agentId, actor);
  assert.equal(
    connectionReturn("github", new URL(url).searchParams.get("state"))?.agentId,
    agentId,
  );
  const state = new URL(url).searchParams.get("state")!;
  assert.throws(() =>
    installationAuthorization(cookie, "clerk:bob", state, "12", actor),
  );
  assert.throws(() =>
    installationAuthorization(cookie, "clerk:alice", "wrong", "12", actor),
  );
  assert.throws(() => installationStart(actor, "bad-agent", actor));
  const next = installationAuthorization(
    cookie,
    "clerk:alice",
    state,
    "12",
    actor,
  );
  assert.equal(new URL(next.url).searchParams.get("state"), state);
  const queries: unknown[][] = [];
  const store = {
    owner: "clerk:alice",
    transaction: async (run: () => Promise<unknown>) => run(),
    query: async (sql: string, values: unknown[]) => {
      if (sql.includes("FROM lux_openai_keys"))
        return { rows: [], rowCount: 0 };
      queries.push(values);
      return { rows: [], rowCount: 1 };
    },
  } as unknown as PostgresStore;
  let userHasInstallation = false;
  globalThis.fetch = async (input) => {
    const target = String(input);
    if (target.endsWith("/login/oauth/access_token"))
      return Response.json({ access_token: "user-token" });
    if (target.includes("/user/installations?"))
      return Response.json({
        installations: userHasInstallation ? [{ id: 12 }] : [],
      });
    if (target.endsWith("/user")) return Response.json({ id: 99 });
    if (target.endsWith("/app/installations/12"))
      return Response.json({
        account: { login: "example" },
        suspended_at: null,
      });
    throw new Error(`Unexpected GitHub request: ${target}`);
  };
  try {
    await assert.rejects(
      () => finishInstallation(store, next.cookie, state, "code", actor),
      /cannot use this installation/,
    );
    assert.equal(queries.length, 0);
    userHasInstallation = true;
    const deployment = await finishInstallation(
      store,
      next.cookie,
      state,
      "code",
      actor,
    );
    assert.equal(deployment, agentId);
    assert.equal(
      connectionDestination(
        githubReturnDestination(deployment, undefined),
        "personal",
      ).href,
      `https://luxagent.dev/personal/agents?github=connected&agentId=${agentId}#agent/${agentId}`,
    );
    // Automatic fixes opens Connections over Agents on success.
    for (const kind of ["agent", "finding"] as const) {
      const id = randomUUID();
      const fixes = installationStart(actor, undefined, actor, undefined, {
        kind,
        id,
      });
      const value = new URL(fixes.url).searchParams.get("state")!;
      const attempt = connectionReturn("github", value)!;
      assert.equal(attempt.agentId, undefined);
      assert.deepEqual(attempt.restart, { kind, id });
      const setup = installationAuthorization(
        fixes.cookie,
        actor,
        value,
        "12",
        actor,
      );
      const selected = await finishInstallation(
        store,
        setup.cookie,
        value,
        "code",
        actor,
      );
      for (const outcome of ["connected", "cancelled", "failed"] as const) {
        assert.equal(
          connectionDestination(
            githubReturnDestination(
              outcome === "connected" ? selected : undefined,
              attempt.returnTo,
              outcome,
            ),
            "personal",
          ).href,
          "https://luxagent.dev/personal/agents?github=" + outcome,
          kind + " " + outcome,
        );
      }
    }
    assert.deepEqual(queries[0]!.slice(0, 4), [
      "clerk:alice",
      12,
      "example",
      99,
    ]);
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
        mode: "first",
        projectId: project.id,
        name: "Site check",
        task: "Check the site.",
        maxCostCents: 500,
      }),
    );
    await pool.query(
      `INSERT INTO lux_github_installations(owner,installation_id,account_login,github_user_id,access_box)
       VALUES($1,12,'example',99,$2)`,
      [owner, seal("user-token", `${owner}:12:github:access`)],
    );
    const originalFetch = globalThis.fetch;
    let repositoryAccessible = false;
    let activeToken = "user-token";
    let refreshCount = 0;
    let reviewPages = false;
    globalThis.fetch = async (input, init) => {
      const target = String(input);
      // Starting a run looks up the model. The suite answers that offline, but
      // alone this file would send its made-up key to OpenAI, which refuses it.
      if (target.startsWith("https://api.openai.com/v1/models/"))
        return Response.json({ id: target.split("/").at(-1), object: "model" });
      if (target.endsWith("/login/oauth/access_token")) {
        refreshCount++;
        assert.equal(
          JSON.parse(String(init?.body)).grant_type,
          "refresh_token",
        );
        activeToken = "new-user-token";
        return Response.json({
          access_token: activeToken,
          refresh_token: "new-refresh-token",
          expires_in: 28800,
        });
      }
      assert.equal(
        new Headers(init?.headers).get("authorization"),
        `Bearer ${activeToken}`,
      );
      if (target.includes("/user/installations/12/repositories?"))
        return Response.json({
          total_count: reviewPages ? 101 : repositoryAccessible ? 1 : 0,
          repositories: repositoryAccessible
            ? [
                {
                  id: 34,
                  full_name:
                    reviewPages && !target.endsWith("page=2")
                      ? "example/other"
                      : "example/site",
                  private: true,
                },
              ]
            : [],
        });
      if (target.endsWith("/repos/example/site"))
        return repositoryAccessible
          ? Response.json({ id: 34, full_name: "example/site" })
          : Response.json({}, { status: 404 });
      throw new Error(`Unexpected GitHub request: ${target}`);
    };
    try {
      assert.deepEqual(
        (await installationRepositories(store, 12, 1)).repositories,
        [],
      );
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
      await assert.rejects(
        () =>
          saveDeploymentRule(store, {
            installationId: 12,
            repositoryId: 34,
            repositoryName: "example/site",
            agentId: agent.id,
          }),
        /unavailable/,
      );
      repositoryAccessible = true;
      assert.deepEqual(
        (await installationRepositories(store, 12, 1)).repositories,
        [{ id: 34, full_name: "example/site", private: true }],
      );
      await saveDeploymentRule(store, {
        installationId: 12,
        repositoryId: 34,
        repositoryName: "example/site",
        agentId: agent.id,
        maxRunsPerDay: 5,
      });
      await pool.query(
        "UPDATE lux_github_installations SET refresh_box=$2,expires_at=now()-interval '1 minute' WHERE owner=$1",
        [owner, seal("refresh-token", `${owner}:12:github:refresh`)],
      );
      await installationRepositories(store, 12, 1);
      assert.equal(refreshCount, 1);
      // Request-scoped reuse must retain repository membership, token refresh,
      // owner isolation and deletion guards, including a match on a later page.
      reviewPages = true;
      const query = PostgresStore.prototype.query;
      let tokenReads = 0;
      const tracking = t.mock.method(
        PostgresStore.prototype,
        "query",
        function (this: PostgresStore, sql: string, values: unknown[] = []) {
          if (sql.includes("SELECT access_box,refresh_box,expires_at"))
            tokenReads++;
          return query.call(this, sql, values);
        },
      );
      try {
        assert.equal(
          (
            await reviewGithub(store, {
              installationId: 12,
              repository: "example/site",
            })
          ).token,
          activeToken,
        );
        assert.equal(tokenReads, 1);
        await assert.rejects(
          () =>
            reviewGithub(other, {
              installationId: 12,
              repository: "example/site",
            }),
          /Connect this GitHub installation/,
        );
        await assert.rejects(
          () =>
            reviewGithub(store, {
              installationId: 12,
              repository: "example/missing",
            }),
          /Choose a repository/,
        );
      } finally {
        tracking.mock.restore();
        reviewPages = false;
      }
      await installationRepositories(store, 12, 1);
      assert.equal(refreshCount, 1);
      const rules = (await deploymentSettings(store)).rules;
      assert.equal(rules.length, 1);
      assert.equal((await deploymentSettings(other)).rules.length, 0);
      await changeDeploymentRule(store, rules[0].id, false);
      repositoryAccessible = false;
      await assert.rejects(
        () => changeDeploymentRule(store, rules[0].id, true),
        /unavailable/,
      );
      repositoryAccessible = true;
      await changeDeploymentRule(store, rules[0].id, true);
      const event = {
        installation: { id: 12 },
        repository: { id: 34, full_name: "example/site" },
        deployment: { id: 56, environment: "Production" },
        deployment_status: { id: 78, state: "success" },
      };
      const receiver = new PostgresStore("__github__", pool);
      await pool.query(
        "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
        [owner, seal("sk-test-key", `${owner}:openai`)],
      );
      const missing = missingServices();
      for (const name of missing) process.env[name] = "local-test";
      try {
        await receiveGithubWebhook(receiver, "deployment_status", {
          ...event,
          deployment: { id: 58, environment: "Production" },
        });
      } finally {
        for (const name of missing) delete process.env[name];
      }
      const queued = await pool.query(
        "SELECT run_id,result FROM lux_deployment_events WHERE deployment_id=58",
      );
      assert.equal(queued.rows[0].result, "queued");
      assert.equal(
        (await store.get("run", queued.rows[0].run_id)).deployment?.repository,
        "example/site",
      );
      await receiveGithubWebhook(receiver, "deployment_status", {
        ...event,
        deployment: { id: 58, environment: "Production" },
      });
      assert.equal((await store.list("run")).length, 1);
      repositoryAccessible = false;
      await receiveGithubWebhook(receiver, "deployment_status", event);
      await receiveGithubWebhook(receiver, "deployment_status", event);
      const recorded = await pool.query(
        "SELECT result,reason FROM lux_deployment_events WHERE deployment_id=56",
      );
      assert.equal(recorded.rowCount, 1);
      assert.equal(recorded.rows[0].result, "skipped");
      assert.match(recorded.rows[0].reason, /unavailable/);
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
      assert.equal((await store.list("run")).length, 1);
      await receiveGithubWebhook(receiver, "github_app_authorization", {
        action: "revoked",
        sender: { id: 99 },
      });
      assert.equal((await deploymentSettings(store)).installations.length, 0);
      assert.equal((await deploymentSettings(store)).rules.length, 0);
    } finally {
      globalThis.fetch = originalFetch;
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
    repository: { id: 34, full_name: "example/site" },
    deployment: { id: 56, environment: "Production" },
    deployment_status: { id: 78, state: "pending" },
  };
  await receiveGithubWebhook(store, "deployment_status", event);
  assert.equal(statements.length, 0);
  await receiveGithubWebhook(store, "deployment_status", {
    ...event,
    deployment_status: { id: 80, state: "failure" },
  });
  assert.equal(statements.length, 0);
  await receiveGithubWebhook(store, "deployment_status", {
    ...event,
    deployment_status: { id: 79, state: "success" },
  });
  assert.equal(statements.length, 1);
});

test("repository connection returns to the review queue without changing agent setup returns", () => {
  process.env.APP_ORIGIN = "https://luxagent.dev";
  assert.equal(
    githubReturnDestination(undefined, "reviews").href,
    "https://luxagent.dev/#reviews",
  );
  assert.equal(
    githubReturnDestination(undefined, "https://evil.example").hash,
    "#agents",
  );

  assert.equal(
    connectionDestination(
      githubReturnDestination(undefined, "repositories"),
      "northwind",
    ).href,
    "https://luxagent.dev/northwind/findings?github=repositories",
  );
  // A refusal or a failure returns to the page that asked.
  assert.equal(
    connectionDestination(
      githubReturnDestination(undefined, "repositories", "cancelled"),
      "northwind",
    ).href,
    "https://luxagent.dev/northwind/findings?github=cancelled",
  );
  assert.equal(
    githubReturnDestination(undefined, "reviews", "failed").href,
    "https://luxagent.dev/?github=failed#reviews",
  );
  const id = randomUUID();
  assert.equal(githubReturnDestination(id, "reviews").hash, `#agent/${id}`);
  const project = randomUUID();
  for (const outcome of [
    "connected",
    "failed",
    "restart",
    "cancelled",
  ] as const) {
    const create = connectionDestination(
      githubReturnDestination(undefined, "create-agent", outcome),
      "northwind",
    );
    assert.equal(create.pathname, "/northwind/agents");
    assert.equal(create.hash, "#agents/create");
    assert.equal(
      create.searchParams.get("github"),
      outcome === "connected" ? null : outcome,
    );
    const result = connectionDestination(
      githubReturnDestination(undefined, "fixes-" + project, outcome),
      "northwind",
    );
    assert.equal(result.hash, "#workspace/automatic-fixes?detail=" + project);
    assert.equal(
      result.searchParams.get("github"),
      outcome === "connected" ? null : outcome,
    );
  }
  assert.equal(
    githubReturnDestination(undefined, "fixes-" + project + "/bad").hash,
    "#agents",
  );
});

test("zero-padded GitHub installation IDs still require owner approval to disconnect", async () => {
  const { gateAgentAction } = await import("../src/action-approvals.ts");
  const access = {
    id: randomUUID(),
    owner: "clerk:alice",
    scopes: ["read", "write", "cleanup"],
  };
  const store = {
    owner: "clerk:alice",
    transaction: async <T>(run: () => Promise<T>) => run(),
    query: async (sql: string, values: unknown[]) => {
      if (sql.includes("FROM lux_github_installations")) {
        return values[1] === 12345678
          ? { rows: [{ account_login: "example" }], rowCount: 1 }
          : { rows: [], rowCount: 0 };
      }
      if (sql.includes("count(*)")) return { rows: [{ n: 0 }], rowCount: 1 };
      if (sql.includes("INSERT INTO lux_action_approvals")) {
        return {
          rows: [
            {
              id: values[0],
              action: "github.disconnect",
              expires_at: new Date(Date.now() + 600_000).toISOString(),
            },
          ],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    },
  } as unknown as PostgresStore;

  const paddedRequest = new Request(
    "https://luxagent.dev/api/v1/deployments/github/installations/0000000012345678",
    { method: "DELETE" },
  );
  const gate = await gateAgentAction(store, access, paddedRequest);
  assert.equal(gate.kind, "approval");

  const overflowRequest = new Request(
    "https://luxagent.dev/api/v1/deployments/github/installations/99999999999999999999",
    { method: "DELETE" },
  );
  await assert.rejects(
    () => gateAgentAction(store, access, overflowRequest),
    /GitHub installation not found\./,
  );
});

test("GitHub can start again at setup or on return", async () => {
  const owner = "workspace:" + randomUUID();
  const actor = "clerk:first";
  const { cookie, url } = installationStart(owner, undefined, actor);
  const state = new URL(url).searchParams.get("state")!;
  const next = installationAuthorization(cookie, owner, state, "12", actor);
  const second = installationStart(owner, undefined, actor);
  const secondStep = installationAuthorization(
    second.cookie,
    owner,
    new URL(second.url).searchParams.get("state"),
    "12",
    actor,
  );
  const expired = seal(
    JSON.stringify({
      owner,
      actor,
      state,
      installationId: 12,
      expires: Date.now() - 1,
    }),
    "github-install-state",
  );
  const old = seal(
    JSON.stringify({
      owner,
      state,
      installationId: 12,
      expires: Date.now() + 60000,
    }),
    "github-install-state",
  );
  const store = {
    owner,
    query: async () => ({ rows: [], rowCount: 0 }),
  } as unknown as PostgresStore;
  globalThis.fetch = async () => {
    throw new Error("Unexpected token exchange");
  };
  for (const [start, finish, person] of [
    [cookie, next.cookie, "clerk:second"],
    [old, old, actor],
    [second.cookie, secondStep.cookie, actor],
    [expired, expired, actor],
    [undefined, undefined, actor],
  ] as const) {
    await assert.rejects(
      finishInstallation(store, finish, state, "code", person),
      ConnectionRestart,
    );
    assert.throws(
      () => installationAuthorization(start, owner, state, "12", person),
      ConnectionRestart,
    );
  }
});

test("only the original person and workspace get the GitHub restart page", () => {
  const actor = "clerk:first";
  const owner = "workspace:" + randomUUID();
  const second = installationStart(owner, undefined, actor);
  for (const kind of ["agent", "finding", "agents"] as const) {
    const id = randomUUID();
    const first = installationStart(
      owner,
      undefined,
      actor,
      kind === "agents" ? "repositories" : undefined,
      kind === "agents" ? { kind } : { kind, id },
    );
    const state = new URL(first.url).searchParams.get("state")!;
    assert.throws(
      () => installationAuthorization(second.cookie, owner, state, "12", actor),
      ConnectionRestart,
    );
    const attempt = connectionReturn("github", state, { actor, owner });
    assert.equal(
      connectionReturn("github", state, { actor: "clerk:other", owner }),
      undefined,
    );
    assert.equal(
      connectionReturn("github", state, { actor, owner: actor }),
      undefined,
    );
    const destination = connectionDestination(
      githubReturnDestination(undefined, attempt?.returnTo, "restart"),
      "northwind",
      attempt,
    );
    assert.equal(
      destination.href,
      "https://luxagent.dev/northwind/agents?github=restart&restartFrom=" +
        kind +
        (kind === "agents" ? "" : "#" + kind + "/" + id),
    );
    if (kind === "agents") {
      for (const outcome of ["connected", "cancelled", "failed"] as const) {
        assert.equal(
          connectionDestination(
            githubReturnDestination(undefined, attempt?.returnTo, outcome),
            "northwind",
          ).href,
          "https://luxagent.dev/northwind/findings?github=" +
            (outcome === "connected" ? "repositories" : outcome),
        );
      }
    } else {
      assert.throws(() =>
        installationStart(owner, undefined, actor, undefined, {
          kind,
          id: "https://example.com/",
        }),
      );
    }
  }
});

test("a GitHub success uses only the fixes destination in the current workspace", async () => {
  const owner = "workspace:" + randomUUID();
  const actor = "clerk:first";
  const restart = { kind: "agent", id: randomUUID() } as const;
  const fixes = { kind: "finding", id: randomUUID() } as const;
  const store = {
    get(kind: string, id: string) {
      assert.deepEqual({ kind, id }, fixes);
      return { id };
    },
  };
  for (const page of [undefined, fixes]) {
    const start = installationStart(
      owner,
      undefined,
      actor,
      undefined,
      restart,
      page,
    );
    const state = new URL(start.url).searchParams.get("state");
    const attempt = connectionReturn("github", state, { actor, owner });
    assert.deepEqual(attempt?.restart, restart);
    assert.deepEqual(attempt?.fixes, page);
    assert.equal(
      connectionReturn("github", state, { actor, owner: actor }),
      undefined,
    );
    const destination = await githubSuccess(
      store,
      undefined,
      attempt?.returnTo,
      attempt,
    );
    assert.equal(
      connectionDestination(destination, "shop").href,
      "https://luxagent.dev/shop/agents?github=" +
        (page ? "fixes#finding/" + fixes.id : "connected"),
    );
    assert.equal(
      connectionDestination(
        githubReturnDestination(undefined, undefined, "restart"),
        "shop",
        attempt,
      ).hash,
      "#agent/" + restart.id,
    );
    if (page) {
      for (const status of [403, 404]) {
        const missing = await githubSuccess(
          {
            get() {
              throw new UserError("Unavailable", status);
            },
          },
          undefined,
          undefined,
          attempt,
        );
        assert.equal(
          connectionDestination(missing, "shop").href,
          "https://luxagent.dev/shop/agents",
        );
      }
    }
  }
  for (const query of [
    { fixesFrom: "https://example.com", fixesId: fixes.id },
    { fixesFrom: "agent", fixesId: "https://example.com" },
  ])
    assert.equal(fixesPageFromQuery(new URLSearchParams(query)), undefined);
});

test("each GitHub tab keeps its own return page", async () => {
  const { integrationRequest } =
    await import("../src/integration-workspace.ts");
  const owner = "workspace:" + randomUUID(),
    actor = "clerk:first";
  const second = installationStart(actor, undefined, actor, "reviews");
  for (const [page, path] of [
    ["repositories", "findings"],
    ["repositories-agents", "agents"],
    ["reviews", "reviews"],
    ["checks", "checks"],
    ["", "agents"],
  ] as const) {
    const first = installationStart(owner, undefined, actor, page);
    const state = new URL(first.url).searchParams.get("state")!;
    const target = connectionReturn("github", state);
    assert.equal(target?.returnTo, page);
    assert.equal(connectionReturn("linear", state), undefined);
    const restart = connectionDestination(
      githubReturnDestination(undefined, target?.returnTo, "restart"),
      "northwind",
    );
    assert.equal(restart.pathname, "/northwind/" + path);
    assert.equal(
      restart.searchParams.get("github"),
      page === "repositories-agents" ? "restart-repositories" : "restart",
    );
    for (const step of ["setup", "callback"]) {
      const request = new Request(
        "https://lux.example/api/integrations/github/" +
          step +
          "?state=" +
          state,
      );
      for (const cookie of [second.cookie, undefined]) {
        assert.equal(
          integrationRequest(request, () => cookie, actor).headers.get(
            "x-lux-workspace",
          ),
          owner,
        );
        assert.equal(
          integrationRequest(request, () => cookie, "clerk:other").headers.get(
            "x-lux-workspace",
          ),
          "clerk:other",
        );
        assert.throws(
          () => installationAuthorization(cookie, owner, state, "12", actor),
          ConnectionRestart,
        );
      }
    }
  }
});

test("connecting from a dashboard page returns to that page", () => {
  const id = randomUUID();
  for (const [start, page] of [
    ["first-findings", "findings"],
    ["first-agents", "agents"],
    ["connections", "workspace/connections?detail=deployments"],
    ["issues-" + id, "workspace/issue-tracking?detail=" + id],
    ["access-" + id, "agent/" + id],
    ["fixes-" + id, "workspace/automatic-fixes?detail=" + id],
  ] as const) {
    for (const result of [
      "connected",
      "failed",
      "cancelled",
      "restart",
    ] as const) {
      const url = githubReturnDestination(undefined, start, result);
      assert.equal(url.hash, "#" + page);
      assert.equal(
        url.searchParams.get("github"),
        result === "connected" ? null : result,
      );
    }
  }
});
