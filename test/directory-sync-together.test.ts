// Failures: a company waits while the directory answers about one member; the
// companies or members of one event or sync wait for each other; more than three
// keep a database connection, in one request or in several; an older answer replaces a newer one; an event
// counts twice; a directory that was turned off or changed meanwhile still saves;
// one unanswered question saves something.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { accountFree } from "./account-free.ts";
import { clerkReply } from "./enterprise-identity.ts";
import { workTogether } from "./work-together.ts";

test("directory members are synced together without holding a company", async (t) => {
  process.env.CLERK_SECRET_KEY = "sk_test_offline_fixture";
  const answers = workTogether();
  // Each person's role in every company directory. Nobody without one is known.
  const roles = new Map<string, string | null>();
  const asked: string[] = [];
  let down = "",
    meanwhile: (org?: string) => Promise<void> = async () => {};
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
      // A failure comes before the other answer.
      if (!org && user === down)
        return clerkReply({ errors: [{ code: "unavailable" }] }, 503);
      await answers.work(() => meanwhile(org));
      return clerkReply(reply);
    },
  );
  // Clerk's library keeps the fetch it finds when it loads.
  const { pageFixture } = await import("./page-fixture.ts");
  const { PostgresStore } = await import("../src/postgres.ts");
  const { directoryNotification, workspaceDirectoryAPI } =
    await import("../src/workspace-directory.ts");
  const { withWorkspaceRequest } = await import("../src/workspace-request.ts");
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
  const access = async (
    store: InstanceType<typeof PostgresStore>,
    user: string,
  ) =>
    (
      await store.query(
        "SELECT role,revoked_at IS NOT NULL AS revoked FROM lux_workspace_members WHERE owner=$1 AND actor=$2",
        [store.owner, `clerk:${user}`],
      )
    ).rows[0];
  const event = (org: string, user: string, id = randomUUID()) =>
    directoryNotification(
      "organizationMembership.updated",
      { organization: { id: org }, public_user_data: { user_id: user } },
      id,
    );
  const quiet = () => {
    asked.length = 0;
    meanwhile = async () => {};
  };
  try {
    const companies = [];
    for (let index = 0; index < 4; index++) {
      const store = await company(`org_${index}`);
      await store.query(
        "INSERT INTO lux_workspace_members(id,owner,actor,email,role,directory_managed) VALUES($1,$2,'clerk:user_maya','old@lux.test','admin',true)",
        [randomUUID(), store.owner],
      );
      companies.push(store);
    }
    const [first] = companies as [(typeof companies)[number]];

    // One change reaches every company of the person.
    roles.set("user_maya", "org:member");
    const free: boolean[] = [];
    // Its sync can't save while this answer is missing.
    meanwhile = async (org) => {
      if (org === "org_0") free.push(await accountFree(f.pool, first.owner));
    };
    answers.expect(6);
    const id = randomUUID();
    await directoryNotification("user.updated", { id: "user_maya" }, id);
    assert.equal(answers.most, 6, "Three companies ask two questions each.");
    assert.deepEqual(free, [true], "The company waited for its directory.");
    for (const store of companies)
      assert.deepEqual(await access(store, "user_maya"), {
        role: "viewer",
        revoked: false,
      });
    quiet();
    await directoryNotification("user.updated", { id: "user_maya" }, id);
    assert.deepEqual(asked, []);

    // The page of members that an administrator syncs.
    for (const name of ["ana", "ben", "cleo", "dan"])
      roles.set(`user_${name}`, "org:member");
    await first.query(
      "INSERT INTO lux_workspace_members(id,owner,actor,email,role) VALUES($1,$2,'clerk:user_boss','boss@lux.test','admin')",
      [randomUUID(), first.owner],
    );
    answers.expect(6);
    await signedIn(
      first,
      "user_boss",
      "/workspace/directory/sync",
      { offset: 0 },
      (request) =>
        workspaceDirectoryAPI(request, first, "/api/workspace/directory/sync"),
    );
    assert.equal(answers.most, 6);
    for (const user of roles.keys())
      assert.equal((await access(first, user)).role, "viewer");

    // Several requests together still leave database connections for others.
    quiet();
    answers.expect(6);
    const people = ["ana", "ben", "cleo", "dan"];
    await Promise.all([
      ...people.map((name) => event("org_0", `user_${name}`)),
      directoryNotification("user.updated", { id: "user_maya" }, randomUUID()),
    ]);
    assert.equal(answers.most, 6);
    assert.equal(asked.length, 16);

    // Two changes of one person, close together. The later one counts.
    quiet();
    let later: Promise<void> | undefined;
    meanwhile = async () => {
      if (later) return;
      roles.set("user_ana", null);
      later = event("org_0", "user_ana");
      await new Promise((done) => setTimeout(done, 300));
      assert.equal(asked.length, 2, "The later change waits for its turn.");
    };
    await event("org_0", "user_ana");
    await later;
    assert.equal((await access(first, "user_ana")).revoked, true);

    // The same event arrives twice at once.
    quiet();
    roles.set("user_ana", "org:admin");
    const twice = randomUUID();
    await Promise.all([1, 2].map(() => event("org_0", "user_ana", twice)));
    assert.equal(asked.length, 2);
    assert.equal((await access(first, "user_ana")).role, "admin");

    // A failed question saves nothing, and the event can come again.
    quiet();
    roles.set("user_ana", "org:member");
    down = "user_ana";
    const failed = randomUUID();
    await assert.rejects(event("org_0", "user_ana", failed));
    assert.equal(answers.open, 0, "A question outlived its turn.");
    assert.equal((await access(first, "user_ana")).role, "admin");
    down = "";
    await event("org_0", "user_ana", failed);
    assert.equal((await access(first, "user_ana")).role, "viewer");

    // After a failure no other company is asked. The event comes again.
    quiet();
    down = "user_maya";
    await assert.rejects(
      directoryNotification("user.updated", { id: "user_maya" }, randomUUID()),
    );
    down = "";
    assert.equal(asked.length, 6);

    // The settings change while the directory answers.
    roles.set("user_ana", "org:admin");
    meanwhile = async () => {
      await f.pool.query(
        "UPDATE lux_workspace_sso SET organization_id='org_new' WHERE owner=$1",
        [first.owner],
      );
    };
    await assert.rejects(event("org_0", "user_ana"), { status: 409 });
    meanwhile = async () => {
      await f.pool.query(
        "UPDATE lux_workspace_directory SET enabled=false WHERE owner=$1",
        [first.owner],
      );
    };
    await event("org_new", "user_ana");
    assert.equal((await access(first, "user_ana")).role, "viewer");
  } finally {
    await f.close();
  }
});
