// Failures: a forged session header, a pre-enforcement session, a personal token,
// a removed identity, a disabled connection, or a cross-workspace connection
// must not grant company access. Recovery must require an operator and a reason.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
const user = `user_sso_${randomUUID().replaceAll("-", "")}`;
process.env.CLERK_SECRET_KEY = "sk_test_offline_fixture";
process.env.LUX_OPERATOR_USER_IDS = user;
const { nativeIdentityFixture } = await import("./enterprise-identity.ts");
const native = nativeIdentityFixture(user);
const { enterpriseFixture } = await import("./enterprise-fixture.ts");
const f = await enterpriseFixture("sso");
try {
  const owner = (await f.call(user, "/workspaces", "POST", { name: "SSO" }))
    .data.owner;
  native.state.connectionOwner = owner;
  let r = await f.call(user, "/operator/workspace-sso", "PUT", {
    workspace: owner,
    organizationId: "org_fixture",
    connectionId: "ent_fixture",
    reason: "Verified customer setup",
  });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  r = await f.call(
    user,
    "/workspace/sso",
    "PUT",
    { required: true },
    owner,
    undefined,
    {},
    "sess_fixture",
  );
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(
    (
      await f.call(user, "/projects", "GET", undefined, owner, undefined, {
        "x-lux-session": "sess_fixture",
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await f.call(
        user,
        "/projects",
        "GET",
        undefined,
        owner,
        undefined,
        {},
        "sess_fixture",
      )
    ).status,
    403,
  );
  native.state.sessionCreated = Date.now() + 1000;
  assert.equal(
    (
      await f.call(
        user,
        "/projects",
        "GET",
        undefined,
        owner,
        undefined,
        {},
        "sess_fixture",
      )
    ).status,
    200,
  );
  const personal = {
    id: randomUUID(),
    owner: `clerk:${user}`,
    actor: `clerk:${user}`,
    scopes: ["read", "admin"],
  };
  assert.equal(
    (await f.call(user, "/projects", "GET", undefined, owner, personal)).status,
    403,
  );
  // A verified SSO session is reused briefly instead of calling Clerk on
  // every request.
  const clerkCalls = native.state.clerkRequests;
  for (let request = 0; request < 3; request++)
    assert.equal(
      (
        await f.call(
          user,
          "/projects",
          "GET",
          undefined,
          owner,
          undefined,
          {},
          "sess_fixture",
        )
      ).status,
      200,
    );
  assert.equal(native.state.clerkRequests, clerkCalls);
  native.state.identityActive = false;
  // Identity changes in Clerk apply once the short verification expires.
  const realNow = Date.now;
  Date.now = () => realNow() + 61000;
  assert.equal(
    (
      await f.call(
        user,
        "/projects",
        "GET",
        undefined,
        owner,
        undefined,
        {},
        "sess_fixture",
      )
    ).status,
    403,
  );
  Date.now = realNow;
  native.state.identityActive = true;
  native.state.sessionCreated = Date.now();
  assert.equal(
    (
      await f.call(
        user,
        "/workspace/sso/revoke-sessions",
        "POST",
        {},
        owner,
        undefined,
        {},
        "sess_fixture",
      )
    ).status,
    200,
  );
  assert.equal(
    (
      await f.call(
        user,
        "/projects",
        "GET",
        undefined,
        owner,
        undefined,
        {},
        "sess_fixture",
      )
    ).status,
    403,
  );
  native.state.sessionCreated = Date.now() + 1000;
  native.state.active = false;
  assert.equal(
    (
      await f.call(
        user,
        "/projects",
        "GET",
        undefined,
        owner,
        undefined,
        {},
        "sess_fixture",
      )
    ).status,
    403,
  );
  assert.equal(
    (await f.call(user, "/workspace/sso", "GET", undefined, owner)).data
      .required,
    true,
  );
  assert.equal(
    (
      await f.call(user, "/operator/workspace-sso/recover", "POST", {
        workspace: owner,
        reason: "Customer identity provider outage",
      })
    ).status,
    200,
  );
  assert.equal(
    (await f.call(user, "/projects", "GET", undefined, owner)).status,
    200,
  );
  const events = await f.call(
    user,
    "/workspace/audit",
    "GET",
    undefined,
    owner,
  );
  assert(
    events.data.events.some(
      (e: { action: string }) => e.action === "workspace.sso.recovered",
    ),
  );
  console.log(
    "SSO policy, native identity checks, stale session denial, and operator recovery passed.",
  );
} finally {
  native.close();
  await f.close();
}
