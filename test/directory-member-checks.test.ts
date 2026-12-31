// Failures: a directory event asks about the person and then about their
// membership, holding the workspace meanwhile; a disabled, deleted or removed
// person keeps access; an outage changes someone's access; the same event is
// applied twice.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { clerkReply, nativeIdentityFixture } from "./enterprise-identity.ts";
import { performanceDatabase } from "./performance-database.ts";

test(
  "a directory event asks both questions about a person together",
  { timeout: 120000 },
  async () => {
    process.env.CLERK_SECRET_KEY = "sk_test_offline_fixture";
    const user = `user_directory${randomUUID().replaceAll("-", "")}`;
    const native = nativeIdentityFixture(user);
    const answer = globalThis.fetch;
    let open = 0,
      most = 0,
      personOutage = false,
      personGone = false;
    globalThis.fetch = async (input, init) => {
      most = Math.max(most, ++open);
      try {
        await new Promise((resolve) => setTimeout(resolve, 20));
        if (personOutage && new Request(input).url.includes("/v1/users/"))
          return clerkReply({ errors: [{ code: "unavailable" }] }, 503);
        if (personGone && new Request(input).url.includes("/v1/users/"))
          return clerkReply({ errors: [{ code: "resource_not_found" }] }, 404);
        return await answer(input, init);
      } finally {
        open--;
      }
    };
    // Clerk's library keeps the fetch it finds when it loads.
    const { database, PostgresStore } = await import("../src/postgres.ts");
    const { personOwner } = await import("../src/identity.ts");
    const { directoryNotification } =
      await import("../src/workspace-directory.ts");
    const db = await performanceDatabase();
    process.env.DATABASE_URL = db.url;
    const pool = database();
    const owner = `workspace:${randomUUID()}`;
    const store = new PostgresStore(owner, pool);
    const event = async (id = randomUUID()) => {
      most = 0;
      await directoryNotification(
        "organizationMembership.updated",
        {
          organization: { id: "org_fixture" },
          public_user_data: { user_id: user },
        },
        id,
      );
    };
    const access = async () =>
      (
        await store.query(
          "SELECT role,email,revoked_at IS NOT NULL AS revoked FROM lux_workspace_members WHERE owner=$1 AND actor=$2",
          [owner, personOwner(user)],
        )
      ).rows[0];
    try {
      await pool.query(
        "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Company',$2)",
        [owner, "clerk:user_owner"],
      );
      await pool.query(
        "INSERT INTO lux_workspace_sso(owner,organization_id,connection_id,required_since,revision) VALUES($1,'org_fixture','ent_fixture',now(),$2)",
        [owner, randomUUID()],
      );
      await pool.query(
        "INSERT INTO lux_workspace_directory(owner,enabled,roles,revision) VALUES($1,true,$2,$3)",
        [
          owner,
          JSON.stringify({ "org:admin": "admin", "org:member": "viewer" }),
          randomUUID(),
        ],
      );
      const member = {
        role: "viewer",
        email: `${user}@example.test`,
        revoked: false,
      };
      native.state.membershipRole = "org:member";
      const first = randomUUID();
      await event(first);
      assert.deepEqual(await access(), member);
      assert.equal(most, 2, "both questions are asked together");

      // A repeated event asks nothing.
      const before = native.state.clerkRequests;
      await event(first);
      assert.equal(native.state.clerkRequests, before);

      // An outage changes nothing, and the event can come again.
      const failed = randomUUID();
      native.state.membershipFailureAfter = 0;
      await assert.rejects(event(failed));
      native.state.membershipFailureAfter = undefined;
      personOutage = true;
      await assert.rejects(event(failed));
      personOutage = false;
      assert.deepEqual(await access(), member);

      native.state.deprovisioned = true;
      await event(failed);
      assert.equal((await access()).revoked, true);
      native.state.deprovisioned = false;
      await event();
      assert.deepEqual(await access(), member);
      personGone = true;
      await event();
      assert.equal((await access()).revoked, true);
      personGone = false;
      await event();
      assert.deepEqual(await access(), member);
      native.state.membershipRole = null;
      await event();
      assert.equal((await access()).revoked, true);
    } finally {
      globalThis.fetch = answer;
      native.close();
      await pool.end();
      await db.close();
    }
  },
);
