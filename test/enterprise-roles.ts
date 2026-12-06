// Failure cases: a viewer mutates data, billing reads target data, an operator
// manages credentials/membership, a scoped token gains its issuer's full role,
// role changes race a write, or the last owner demotes itself.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { enterpriseFixture } from "./enterprise-fixture.ts";
const f = await enterpriseFixture("roles");
const admin = `user_admin_${randomUUID().replaceAll("-", "")}`;
try {
  const workspace = (
    await f.call(admin, "/workspaces", "POST", { name: "Roles" })
  ).data.owner;
  const members: Record<string, string> = {};
  for (const role of ["viewer", "operator", "billing"]) {
    const user = `user_${role}_${randomUUID().replaceAll("-", "")}`;
    const invitation = await f.call(
      admin,
      "/workspace/invitations",
      "POST",
      { email: `${user}@example.test`, role },
      workspace,
    );
    assert.equal(invitation.status, 201);
    assert.equal(
      (
        await f.call(user, "/workspace/invitations/accept", "POST", {
          token: invitation.data.token,
        })
      ).status,
      200,
    );
    members[role] = user;
  }
  const viewer = members.viewer!,
    operator = members.operator!,
    billing = members.billing!;
  assert.equal(
    (
      await f.call(
        viewer,
        "/projects",
        "POST",
        { name: "Forbidden", origin: "https://example.test" },
        workspace,
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await f.call(
        viewer,
        "/workspace/invitations",
        "POST",
        { email: "other@example.test" },
        workspace,
      )
    ).status,
    403,
  );
  const project = await f.call(
    operator,
    "/projects",
    "POST",
    { name: "Allowed", origin: "https://example.test" },
    workspace,
  );
  assert.equal(project.status, 201);
  assert.equal(
    (
      await f.call(
        operator,
        "/account/provider-keys",
        "GET",
        undefined,
        workspace,
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await f.call(
        operator,
        "/workspace",
        "PUT",
        { name: "Forbidden" },
        workspace,
      )
    ).status,
    403,
  );
  // A change outside the published operation list needs an administrator,
  // so a new route never becomes available to operators by default.
  assert.equal(
    (
      await f.call(
        operator,
        `/projects/${project.data.id}/unpublished-change`,
        "POST",
        {},
        workspace,
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await f.call(
        viewer,
        `/projects/${project.data.id}`,
        "GET",
        undefined,
        workspace,
      )
    ).status,
    200,
  );
  assert.equal(
    (
      await f.call(
        billing,
        `/projects/${project.data.id}`,
        "GET",
        undefined,
        workspace,
      )
    ).status,
    403,
  );
  assert.equal(
    (await f.call(billing, "/account", "GET", undefined, workspace)).status,
    200,
  );
  const state = await f.call(billing, "/state", "GET", undefined, workspace);
  assert.equal(state.status, 200);
  assert.deepEqual(state.data.projects, []);
  assert.deepEqual(state.data.agents, []);
  const token = {
    id: randomUUID(),
    owner: `clerk:${operator}`,
    scopes: ["read"],
  };
  assert.equal(
    (
      await f.call(
        operator,
        "/projects",
        "POST",
        { name: "Forbidden", origin: "https://example.test" },
        workspace,
        token,
        { "idempotency-key": randomUUID() },
      )
    ).status,
    403,
  );
  const team = (await f.call(admin, "/workspace", "GET", undefined, workspace))
    .data;
  const operatorId = team.members.find(
    (m: { actor: string }) => m.actor === `clerk:${operator}`,
  ).id;
  const lock = await f.pool.connect();
  let pending: ReturnType<typeof f.call> | undefined;
  try {
    await lock.query("BEGIN");
    await lock.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      workspace,
    ]);
    pending = f.call(
      operator,
      "/projects",
      "POST",
      { name: "Revocation race", origin: "https://example.test" },
      workspace,
    );
    let waiting = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      waiting = !!(
        await f.pool.query(
          "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event='advisory' LIMIT 1",
        )
      ).rowCount;
      if (waiting) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert(
      waiting,
      "The customer write must be waiting for the workspace lock.",
    );
    await lock.query(
      "UPDATE lux_workspace_members SET role='viewer' WHERE owner=$1 AND id=$2",
      [workspace, operatorId],
    );
    await lock.query("COMMIT");
    assert.equal(
      (await pending).status,
      403,
      "A stale role must not authorize a write after the lock is acquired.",
    );
  } finally {
    await lock.query("ROLLBACK");
    lock.release();
  }
  assert.equal(
    (
      await f.call(
        admin,
        `/workspace/members/${operatorId}`,
        "PATCH",
        { role: "viewer" },
        workspace,
      )
    ).status,
    200,
  );
  assert.equal(
    (
      await f.call(
        operator,
        "/projects",
        "POST",
        { name: "Forbidden", origin: "https://example.test" },
        workspace,
      )
    ).status,
    403,
  );
  const ownerId = team.members.find(
    (m: { actor: string }) => m.actor === `clerk:${admin}`,
  ).id;
  assert.equal(
    (
      await f.call(
        admin,
        `/workspace/members/${ownerId}`,
        "PATCH",
        { role: "viewer" },
        workspace,
      )
    ).status,
    409,
  );
  console.log("Workspace role and delegated scope journey passed.");
} finally {
  await f.close();
}
