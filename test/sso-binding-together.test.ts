// Failures: connecting company sign-in asks the identity service about the
// connection and then about the organization; an organization of another workspace
// is accepted; a wrong connection is hidden by another failure; something is saved
// although one answer is missing.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { clerkReply } from "./enterprise-identity.ts";
import { workTogether } from "./work-together.ts";

test("company sign-in is checked with two questions at once", async (t) => {
  process.env.CLERK_SECRET_KEY = "sk_test_offline_fixture";
  process.env.LUX_OPERATOR_USER_IDS = "user_operator";
  const answers = workTogether();
  const workspace = `workspace:${randomUUID()}`;
  let bound = workspace,
    domains = ["lux.test"],
    active = true,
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
      if (url.pathname === "/v1/organizations/org_1")
        return clerkReply({
          object: "organization",
          id: "org_1",
          name: "Company",
          private_metadata: { luxWorkspaceOwner: bound },
          public_metadata: {},
        });
      assert.equal(url.pathname, "/v1/enterprise_connections/ent_1");
      return clerkReply({
        object: "enterprise_connection",
        id: "ent_1",
        organization_id: "org_1",
        active,
        disable_additional_identifications: true,
        authenticatable: true,
        domains,
        provider: "saml_custom",
        name: "Company SSO",
      });
    },
  );
  // Clerk's library keeps the fetch it finds when it loads.
  const { pageFixture } = await import("./page-fixture.ts");
  const f = await pageFixture();
  const bind = () =>
    f.open("/operator/workspace-sso", {
      actor: "clerk:user_operator",
      owner: "clerk:user_operator",
      method: "PUT",
      body: {
        workspace,
        organizationId: "org_1",
        connectionId: "ent_1",
        reason: "Verified customer setup",
      },
    });
  const saved = async () =>
    (
      await f.pool.query(
        "SELECT connection_id FROM lux_workspace_sso WHERE owner=$1",
        [workspace],
      )
    ).rows.map((row) => row.connection_id);
  try {
    await f.pool.query(
      "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Company','clerk:user_boss')",
      [workspace],
    );
    const inactive = { status: 409, message: /must be active/ };
    active = false;
    await assert.rejects(bind(), inactive);
    down = "organizations";
    await assert.rejects(bind(), inactive);
    active = true;
    await assert.rejects(bind());
    down = "enterprise";
    await assert.rejects(bind());
    down = "";
    bound = "workspace:other";
    await assert.rejects(bind(), { status: 409, message: /must be bound/ });
    bound = workspace;
    domains = [];
    await assert.rejects(bind(), {
      status: 409,
      message: /verified enterprise/,
    });
    domains = ["lux.test"];
    assert.deepEqual(await saved(), []);

    asked = 0;
    answers.expect(2);
    await bind();
    assert.equal(answers.most, 2);
    assert.equal(asked, 2);
    assert.deepEqual(await saved(), ["ent_1"]);
  } finally {
    await f.close();
  }
});
