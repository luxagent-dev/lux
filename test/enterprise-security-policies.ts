import "./clerk-accounts.ts";
import { PostgresStore } from "../src/postgres.ts";
import { enqueue } from "../src/hosted-runs.ts";
// Failures: changing UI or using a token bypasses policy; old agent settings or
// a queued/background start sends work to an unapproved provider, model,
// environment, or origin; a restrictive spending policy prevents stopping work.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { enterpriseFixture } from "./enterprise-fixture.ts";
const f = await enterpriseFixture("security-policies");
const user = `user_policy_${randomUUID().replaceAll("-", "")}`;
Object.assign(process.env, {
  NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_test_offline",
  CLERK_SECRET_KEY: "sk_test_offline",
  CLERK_WEBHOOK_SIGNING_SECRET: "offline",
});
try {
  const owner = (
    await f.call(user, "/workspaces", "POST", { name: "Governance" })
  ).data.owner;
  const call = async (path: string, method = "GET", body?: unknown) => {
    if (path === "/workspace/policy" && method === "PUT") {
      const current = await f.call(user, path, "GET", undefined, owner);
      return f.call(
        user,
        path,
        method,
        { ...(body as object), expectedRevision: current.data.revision },
        owner,
      );
    }
    return f.call(user, path, method, body, owner);
  };
  const project = (
    await call("/projects", "POST", {
      name: "Private app",
      origin: "https://target.example.test",
    })
  ).data;
  const agent = (
    await call("/agents", "POST", {
      projectId: project.id,
      model: "gpt-6.2-sol",
      execution: "openai_hosted",
    })
  ).data;
  const { revision: initialRevision, ...defaults } = (
    await call("/workspace/policy")
  ).data;
  assert.equal(
    (
      await call("/workspace/policy", "PUT", {
        ...defaults,
        providers: ["anthropic"],
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await f.call(
        user,
        "/workspace/policy",
        "PUT",
        { ...defaults, expectedRevision: initialRevision },
        owner,
      )
    ).status,
    409,
  );
  let result = await call(`/agents/${agent.id}/runs`, "POST", {});
  assert.equal(result.status, 403, JSON.stringify(result.data));
  assert.match(result.data.error, /provider/i);
  await assert.rejects(
    () => enqueue(new PostgresStore(owner, f.pool), agent.id, true),
    /model provider/i,
  );
  await call("/workspace/policy", "PUT", {
    ...defaults,
    models: ["gpt-6-luna"],
  });
  result = await call(`/agents/${agent.id}/runs`, "POST", {});
  assert.equal(result.status, 403);
  assert.match(result.data.error, /model/i);
  const state = await call("/state");
  assert.deepEqual(state.data.allowedModels, ["gpt-6-luna"]);
  assert.equal(
    (await call("/account/launch-defaults", "PATCH", { model: "gpt-6.2-sol" }))
      .status,
    403,
  );
  await call("/workspace/policy", "PUT", {
    ...defaults,
    executions: ["local_worker"],
  });
  result = await call(`/agents/${agent.id}/runs`, "POST", {});
  assert.equal(result.status, 403);
  assert.match(result.data.error, /execution/i);
  await call("/workspace/policy", "PUT", {
    ...defaults,
    origins: ["https://approved.example.test"],
  });
  result = await call(`/agents/${agent.id}/runs`, "POST", {});
  assert.equal(result.status, 403);
  assert.match(result.data.error, /origin/i);
  const preview = await call(`/agents/${agent.id}/preflight`, "POST", {});
  assert.equal(preview.status, 200);
  assert.equal(preview.data.ready, false);
  assert.match(preview.data.checks[0].detail, /origin/i);
  await call("/workspace/policy", "PUT", {
    ...defaults,
    credentialRoles: [],
    exportRoles: [],
    spendingRoles: [],
  });
  assert.equal(
    (
      await call(`/projects/${project.id}/login-credentials`, "PUT", {
        username: "private",
        password: "never-saved",
      })
    ).status,
    403,
  );
  assert.equal((await call(`/runs/${randomUUID()}/export`)).status, 403);
  // A finding report is a download with selected evidence attached.
  assert.equal((await call(`/findings/${randomUUID()}/report`)).status, 403);
  assert.equal(
    (await call(`/agents/${agent.id}/runs`, "POST", {})).status,
    403,
  );
  // Stopping an existing allocation is outside spending authorization.
  assert.notEqual(
    (await call(`/runs/${randomUUID()}/control`, "POST", { command: "stop" }))
      .status,
    403,
  );
  await call("/workspace/policy", "PUT", defaults);
  const connector = await call("/workspace/connectors", "POST", {
    name: "Test connector",
    image: `sha256:${randomBytes(32).toString("hex")}`,
    origins: [project.origin],
    capacity: 1,
  });
  assert.equal(connector.status, 200);
  const quickstart = {
    project: { name: project.name, origin: project.origin },
    agent: {
      execution: "local_worker",
      connectorId: connector.data.id,
      software: {
        packages: [{ name: "example-cli", version: "1.0.0" }],
        commands: [
          { program: "example", prefix: ["list"], purpose: "List items" },
        ],
        credentials: [{ label: "Fixture key", variable: "FIXTURE_KEY" }],
      },
    },
    credentials: [
      { name: "LUX_TARGET_SOFTWARE_FIXTURE_KEY", value: "fixture-value" },
    ],
  };
  const operator = `user_quickstart_${randomUUID().replaceAll("-", "")}`;
  const invitation = await call("/workspace/invitations", "POST", {
    email: `${operator}@example.test`,
    role: "operator",
  });
  assert.equal(invitation.status, 201);
  assert.equal(
    (
      await f.call(operator, "/workspace/invitations/accept", "POST", {
        token: invitation.data.token,
      })
    ).status,
    200,
  );
  const approve = (actor: string, body: unknown, scopes?: string[]) =>
    f.call(
      actor,
      "/quickstart/approve",
      "POST",
      body,
      owner,
      scopes && {
        id: "quickstart-permissions",
        owner,
        actor: `clerk:${actor}`,
        scopes,
      },
    );
  const noCredentials = await approve(operator, {
    project: quickstart.project,
    agent: { name: "Browser check" },
    credentials: [],
  });
  assert.equal(noCredentials.status, 201, JSON.stringify(noCredentials.data));
  for (const scopes of [undefined, ["write", "credentials"]]) {
    const denied = await approve(operator, quickstart, scopes);
    assert.equal(denied.status, 403);
    assert.match(denied.data.error, /requires the credentials permission/);
  }
  const writeOnly = await approve(user, quickstart, ["write"]);
  assert.equal(writeOnly.status, 403);
  assert.match(writeOnly.data.error, /requires the credentials permission/);

  const lock = await f.pool.connect();
  try {
    await lock.query("BEGIN");
    await lock.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      owner,
    ]);
    const pending = call(`/projects/${project.id}/login-credentials`, "PUT", {
      username: "private",
      password: "never-saved",
    });
    const pendingApproval = approve(user, quickstart, ["write", "credentials"]);
    let waiting = false;
    for (let attempt = 0; attempt < 200; attempt++) {
      waiting =
        (
          await f.pool.query(
            "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event='advisory'",
          )
        ).rows[0].n === 2;
      if (waiting) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert(waiting, "Credential change must wait for the workspace lock.");
    await lock.query(
      "UPDATE lux_workspace_policies SET policy=$2 WHERE owner=$1",
      [owner, JSON.stringify({ ...defaults, credentialRoles: [] })],
    );
    await lock.query("COMMIT");
    assert.equal((await pending).status, 403);
    const denied = await pendingApproval;
    assert.equal(denied.status, 403);
    assert.match(denied.data.error, /workspace policy/i);
    const browserDenied = await approve(user, quickstart);
    assert.equal(browserDenied.status, 403);
    assert.match(browserDenied.data.error, /workspace policy/i);
  } finally {
    await lock.query("ROLLBACK");
    lock.release();
  }
  assert.equal(
    (
      await f.pool.query(
        "SELECT count(*)::int AS n FROM lux_secrets WHERE owner=$1 AND project_id=$2",
        [owner, project.id],
      )
    ).rows[0].n,
    0,
  );
  await call("/workspace/policy", "PUT", defaults);

  for (const scopes of [undefined, ["write", "credentials"]]) {
    const approved = await approve(user, quickstart, scopes);
    assert.equal(approved.status, 201, JSON.stringify(approved.data));
    assert.equal(approved.data.project.id, project.id);
  }
  assert.equal(
    (
      await f.pool.query(
        "SELECT count(*)::int AS n FROM lux_secrets WHERE owner=$1 AND project_id=$2",
        [owner, project.id],
      )
    ).rows[0].n,
    1,
  );

  result = await call(`/agents/${agent.id}/runs`, "POST", {});
  assert.equal(result.status, 409, JSON.stringify(result.data));
  assert.match(result.data.error, /billing key/i);
  assert.equal(
    (
      await f.pool.query(
        "SELECT count(*)::int AS n FROM lux_records WHERE owner=$1 AND kind='run'",
        [owner],
      )
    ).rows[0].n,
    0,
  );
  console.log(
    "Provider, model, execution, origin, credential, export, and spending policies enforced before allocation.",
  );
} finally {
  await f.close();
}
