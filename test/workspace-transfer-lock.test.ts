// Failures: a transfer holds the workspace while the directory answers up to four
// questions one by one; someone who may not transfer it learns about a member or
// gets another error; an inactive administrator becomes the owner; the workspace
// or the member changes meanwhile and the old answer counts.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { accountFree } from "./account-free.ts";
import { clerkReply } from "./enterprise-identity.ts";
import { waitUntil, workTogether } from "./work-together.ts";

test("a workspace is transferred without waiting for its directory", async (t) => {
  process.env.CLERK_SECRET_KEY = "sk_test_offline_fixture";
  const answers = workTogether();
  // Each person's role in every company directory. Nobody without one is known.
  const roles = new Map<string, string | null>();
  const asked: string[] = [];
  let down = "",
    meanwhile = async () => {};
  t.mock.method(
    globalThis,
    "fetch",
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(new Request(input, init).url);
      assert.equal(url.hostname, "api.clerk.com");
      const org = url.pathname.match(/organizations\/(\w+)\/memberships$/)?.[1];
      const user = org
        ? url.searchParams.get("user_id")
        : url.pathname.split("/").at(-1)!;
      asked.push(`${org ?? "user"} ${user ?? "all"}`);
      const member = (id: string) => ({
        object: "organization_membership",
        id: `orgmem_${id}`,
        role: roles.get(id),
        permissions: [],
        organization: { object: "organization", id: org, name: "Company" },
        public_user_data: { user_id: id, identifier: id },
      });
      if (org && !user)
        return clerkReply({
          data: [...roles.keys()].map(member),
          total_count: roles.size,
        });
      // What the directory says now, however long the answer takes.
      const reply = org
        ? {
            data: roles.get(user!) ? [member(user!)] : [],
            total_count: roles.get(user!) ? 1 : 0,
          }
        : {
            object: "user",
            id: user,
            banned: false,
            locked: false,
            deprovisioned: false,
            primary_email_address_id: "idn_1",
            email_addresses: [
              {
                object: "email_address",
                id: "idn_1",
                email_address: `${user}@lux.test`,
                verification: { status: "verified" },
                linked_to: [],
              },
            ],
            external_accounts: [],
            enterprise_accounts: [],
            phone_numbers: [],
            web3_wallets: [],
          };
      await answers.work(meanwhile);
      return user === down
        ? clerkReply({ errors: [{ code: "unavailable" }] }, 503)
        : clerkReply(reply);
    },
  );
  // Clerk's library keeps the fetch it finds when it loads.
  const { pageFixture } = await import("./page-fixture.ts");
  const { PostgresStore } = await import("../src/postgres.ts");
  const { withWorkspaceRequest } = await import("../src/workspace-request.ts");
  const { workspaceAPI } = await import("../src/workspaces.ts");
  const f = await pageFixture();

  const company = async (org: string, boss = "user_boss") => {
    const owner = `workspace:${randomUUID()}`;
    await f.pool.query(
      "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Company',$2)",
      [owner, `clerk:${boss}`],
    );
    await f.pool.query(
      "INSERT INTO lux_workspace_sso(owner,organization_id,connection_id,required_since,revision) VALUES($1,$2,$3,now(),$4)",
      [owner, org, `ent_${org}`, randomUUID()],
    );
    await f.pool.query(
      "INSERT INTO lux_workspace_directory(owner,enabled,roles,revision) VALUES($1,true,$2,$3)",
      [owner, { "org:admin": "admin", "org:member": "viewer" }, randomUUID()],
    );
    return new PostgresStore(owner, f.pool);
  };

  // Signs someone in to a company whose directory is on. The session check that
  // comes with it isn't part of this test.
  const signedIn = async <T>(
    store: InstanceType<typeof PostgresStore>,
    user: string,
    path: string,
    body: object,
    work: (request: Request) => Promise<T>,
  ) => {
    const required = (on: boolean) =>
      f.pool.query(
        `WITH d AS (UPDATE lux_workspace_directory SET enabled=$2 WHERE owner=$1)
         UPDATE lux_workspace_sso SET required_since=CASE WHEN $2 THEN now() END WHERE owner=$1`,
        [store.owner, on],
      );
    await required(false);
    const request = new Request(`https://lux.test/api${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-lux-workspace": store.owner,
      },
      body: JSON.stringify(body),
    });
    const { revision } = (
      await store.query(
        "SELECT revision FROM lux_workspace_sso WHERE owner=$1",
        [store.owner],
      )
    ).rows[0];
    return withWorkspaceRequest(
      request,
      `clerk:${user}`,
      undefined,
      async (context) => {
        await required(true);
        context.ssoRevision = revision;
        return work(request);
      },
      "sess_test",
    );
  };
  try {
    const store = await company("org_1");
    const join = async (user: string, role = "admin") => {
      const id = randomUUID();
      await f.pool.query(
        "INSERT INTO lux_workspace_members(id,owner,actor,email,role) VALUES($1,$2,$3,$4,$5)",
        [id, store.owner, `clerk:${user}`, `${user}@lux.test`, role],
      );
      return id;
    };
    const boss = await join("user_boss"),
      maya = await join("user_maya"),
      viewer = await join("user_viewer", "viewer");
    for (const user of ["user_boss", "user_maya", "user_viewer"])
      roles.set(user, "org:admin");
    const transfer = (actor: string, memberId: string) => {
      asked.length = 0;
      const path = "/workspace/transfer";
      return signedIn(store, actor, path, { memberId }, (request) =>
        workspaceAPI(request, store, `/api${path}`),
      );
    };
    const owner = async () =>
      (
        await store.query(
          "SELECT owner_actor FROM lux_workspaces WHERE owner=$1",
          [store.owner],
        )
      ).rows[0].owner_actor;
    const free: boolean[] = [];
    meanwhile = async () => {
      free.push(await accountFree(f.pool, store.owner));
    };
    const refused = {
      status: 403,
      message: "Only the workspace owner can transfer ownership.",
    };
    const inactive = {
      status: 409,
      message: "Choose an active administrator.",
    };

    // The owner is still active, so nobody else can give the workspace away.
    // The first request also reads the person's own role, which Lux remembers.
    await assert.rejects(transfer("user_maya", maya), refused);
    await waitUntil(() => answers.open === 0);
    answers.expect(4);
    await assert.rejects(transfer("user_maya", maya), refused);
    assert.equal(answers.most, 4);
    down = "user_maya";
    await assert.rejects(transfer("user_maya", maya), refused);
    await assert.rejects(transfer("user_maya", randomUUID()), refused);
    down = "";

    roles.set("user_maya", "org:member");
    await assert.rejects(transfer("user_boss", maya), inactive);
    await assert.rejects(transfer("user_boss", viewer), inactive);
    assert.deepEqual(asked, [], "A viewer is refused without asking.");
    roles.set("user_maya", "org:admin");
    down = "user_maya";
    await assert.rejects(transfer("user_boss", maya));
    down = "";
    assert.equal(await owner(), "clerk:user_boss");

    // A question of the failed transfer may still be open.
    await waitUntil(() => answers.open === 0);
    free.length = 0;
    answers.expect(2);
    await transfer("user_boss", maya);
    assert.equal(answers.most, 2);
    assert.equal(await owner(), "clerk:user_maya");
    assert(
      free.every((one) => one),
      "The workspace waited for its directory.",
    );

    // An owner who left can be replaced by another administrator.
    roles.set("user_maya", null);
    await transfer("user_boss", boss);
    assert.equal(await owner(), "clerk:user_boss");

    // The member, the directory settings or the owner change while the directory
    // answers.
    roles.set("user_maya", "org:admin");
    const changed = {
      status: 409,
      message: "The workspace changed. Try again.",
    };
    for (const change of [
      `UPDATE lux_workspace_members SET role='viewer' WHERE owner=$1 AND actor='clerk:user_maya'`,
      `UPDATE lux_workspace_directory SET revision=gen_random_uuid() WHERE owner=$1`,
      `UPDATE lux_workspaces SET owner_actor='clerk:user_viewer' WHERE owner=$1`,
    ]) {
      // Lux remembers the person's own role until the settings change.
      meanwhile = async () => {};
      await assert.rejects(transfer("user_boss", randomUUID()), inactive);
      meanwhile = async () => void (await f.pool.query(change, [store.owner]));
      await assert.rejects(transfer("user_boss", maya), changed);
      await f.pool.query(
        "UPDATE lux_workspace_members SET role='admin' WHERE owner=$1 AND actor='clerk:user_maya'",
        [store.owner],
      );
    }
    assert.equal(await owner(), "clerk:user_viewer");
  } finally {
    await f.close();
  }
});
