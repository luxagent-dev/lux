// Failures: turning on directory sync asks the identity service about the
// connection and then about the owner; a wrong connection is hidden by another
// failure; the setting is saved although the owner isn't an administrator, or one
// answer is missing; turning it off asks anything.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { clerkReply } from "./enterprise-identity.ts";
import { workTogether } from "./work-together.ts";

test("directory settings are checked with two questions at once", async (t) => {
  process.env.CLERK_SECRET_KEY = "sk_test_offline_fixture";
  const answers = workTogether();
  let role: string | null = "org:admin",
    provisioning = false,
    down = "",
    asked = 0;
  t.mock.method(
    globalThis,
    "fetch",
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(new Request(input, init).url);
      assert.equal(url.hostname, "api.clerk.com");
      asked++;
      // An outage answers before the other question.
      if (down && url.pathname.includes(down))
        return clerkReply({ errors: [{ code: "unavailable" }] }, 503);
      await answers.work();
      if (url.pathname === "/v1/enterprise_connections/ent_1")
        return clerkReply({
          object: "enterprise_connection",
          id: "ent_1",
          organization_id: "org_1",
          active: true,
          disable_jit_provisioning: !provisioning,
          domains: ["lux.test"],
          provider: "saml_custom",
          name: "Company SSO",
        });
      assert.equal(url.pathname, "/v1/organizations/org_1/memberships");
      assert.equal(url.searchParams.get("user_id"), "user_owner");
      return clerkReply({
        data: role
          ? [
              {
                object: "organization_membership",
                id: "orgmem_1",
                role,
                permissions: [],
                organization: {
                  object: "organization",
                  id: "org_1",
                  name: "Company",
                },
                public_user_data: { user_id: "user_owner", identifier: "o" },
              },
            ]
          : [],
        total_count: role ? 1 : 0,
      });
    },
  );
  // Clerk's library keeps the fetch it finds when it loads.
  const { pageFixture } = await import("./page-fixture.ts");
  const { withWorkspaceRequest } = await import("../src/workspace-request.ts");
  const { workspaceDirectoryAPI } =
    await import("../src/workspace-directory.ts");
  const f = await pageFixture();
  const require = (on: boolean) =>
    f.pool.query(
      "UPDATE lux_workspace_sso SET required_since=CASE WHEN $2 THEN now() END WHERE owner=$1",
      [f.workspace, on],
    );
  // Signs the boss in. The session check that comes with required company
  // sign-in isn't part of this test.
  const save = async (enabled: boolean, required = true) => {
    await require(false);
    const request = new Request("https://lux.test/api/workspace/directory", {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        "x-lux-workspace": f.workspace,
      },
      body: JSON.stringify({
        enabled,
        roles: { "org:admin": "admin", "org:member": "viewer" },
      }),
    });
    return withWorkspaceRequest(
      request,
      f.boss,
      undefined,
      async (context) => {
        await require(required);
        context.ssoRevision = revision;
        return workspaceDirectoryAPI(
          request,
          f.store,
          "/api/workspace/directory",
        );
      },
      "sess_test",
    );
  };
  const revision = randomUUID();
  const enabled = async () =>
    (
      await f.pool.query(
        "SELECT enabled FROM lux_workspace_directory WHERE owner=$1",
        [f.workspace],
      )
    ).rows[0]?.enabled;
  try {
    await f.pool.query(
      "UPDATE lux_workspaces SET owner_actor='clerk:user_owner' WHERE owner=$1",
      [f.workspace],
    );
    await f.pool.query(
      "INSERT INTO lux_workspace_sso(owner,organization_id,connection_id,revision) VALUES($1,'org_1','ent_1',$2)",
      [f.workspace, revision],
    );
    await assert.rejects(save(true, false), {
      message: /Require company SSO/,
    });
    assert.equal(asked, 0);
    const wrongConnection = { status: 409, message: /just-in-time/ };
    provisioning = true;
    await assert.rejects(save(true), wrongConnection);
    down = "memberships";
    await assert.rejects(save(true), wrongConnection);
    provisioning = false;
    await assert.rejects(save(true));
    down = "enterprise";
    await assert.rejects(save(true));
    down = "";
    for (role of ["org:member", null])
      await assert.rejects(save(true), {
        status: 409,
        message: /owner mapped to administrator/,
      });
    assert.equal(await enabled(), undefined);

    role = "org:admin";
    answers.expect(2);
    await save(true);
    assert.equal(answers.most, 2);
    assert.equal(await enabled(), true);
  } finally {
    await f.close();
  }
});
