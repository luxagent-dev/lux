// Failures: a change in the account waits while Linear renews a token; requests
// that come together renew it more than once, and Linear then drops the
// connection; a renewal inside a transaction and one outside wait for each other
// forever; a token that someone connected meanwhile is replaced by the older one;
// a removed connection gives a token; a deleted account, or a person who lost
// access meanwhile, gets a token; a deleted account reaches Linear.
import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as pause } from "node:timers/promises";
import { accountFree } from "./account-free.ts";
import { pageFixture, person } from "./page-fixture.ts";
import { accessToken } from "../src/linear.ts";
import { withCustomerOperation } from "../src/account-status.ts";
import { PostgresStore } from "../src/postgres.ts";
import { withWorkspaceRequest } from "../src/workspace-request.ts";
import { seal } from "../src/secrets.ts";

test("a Linear token is renewed without holding the account", async (t) => {
  const f = await pageFixture();
  process.env.LINEAR_CLIENT_ID = "test-client";
  const owner = person();
  const store = new PostgresStore(owner, f.pool);
  const free: boolean[] = [];
  const used: string[] = [];
  let status = 200,
    meanwhile = async () => {};
  t.mock.method(
    globalThis,
    "fetch",
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      assert.equal(request.url, "https://api.linear.app/oauth/token");
      const sent = new URLSearchParams(await request.text()).get(
        "refresh_token",
      ) as string;
      used.push(sent);
      free.push(await accountFree(f.pool, owner));
      await meanwhile();
      await new Promise((done) => setTimeout(done, 50));
      return Response.json(
        {
          access_token: `new-${sent}`,
          refresh_token: `${sent}+`,
          expires_in: 28800,
          token_type: "Bearer",
        },
        { status },
      );
    },
  );
  const connect = (name: string, expires = "-1 hour") =>
    f.pool.query(
      `INSERT INTO lux_linear_connections(owner,workspace_id,workspace_name,access_box,refresh_box,expires_at)
       VALUES($1,'acme','Acme',$2,$3,now()-interval '1 hour')
       ON CONFLICT(owner) DO UPDATE SET access_box=$2,refresh_box=$3,expires_at=now()+$4::interval`,
      [
        owner,
        seal(`access-${name}`, `${owner}:linear:access`),
        seal(name, `${owner}:linear:refresh`),
        expires,
      ],
    );
  const read = () => accessToken(store);
  try {
    await connect("a");
    await connect("a");
    assert.deepEqual(await Promise.all([read(), read(), read()]), [
      "new-a",
      "new-a",
      "new-a",
    ]);
    assert.deepEqual(used, ["a"]);
    assert.deepEqual(free, [true], "The account waited for Linear.");
    assert.equal(await read(), "new-a");

    // One of them already holds the account, as the start of a run does.
    await connect("b");
    used.length = 0;
    assert.deepEqual(
      await Promise.all([store.transaction(read), read(), read()]),
      ["new-b", "new-b", "new-b"],
    );
    assert.deepEqual(used, ["b"]);

    // Someone connects again while Linear answers.
    await connect("c");
    meanwhile = async () => void (await connect("d", "1 hour"));
    assert.equal(await read(), "access-d");
    meanwhile = async () => {};
    assert.equal(await read(), "access-d");

    await connect("e");
    meanwhile = async () =>
      void (await f.pool.query(
        "DELETE FROM lux_linear_connections WHERE owner=$1",
        [owner],
      ));
    await assert.rejects(read(), {
      message: "Connect Linear in Settings first.",
      status: 409,
    });
    meanwhile = async () => {};

    await connect("f");
    status = 400;
    await assert.rejects(read(), {
      message: "Reconnect Linear in Settings.",
      status: 409,
    });
    status = 200;
    assert.equal(await read(), "new-f");

    // The old token is refused, but someone has connected again meanwhile.
    await connect("g");
    status = 400;
    meanwhile = async () => void (await connect("h", "1 hour"));
    assert.equal(await read(), "access-h");
    meanwhile = async () => {};
    status = 200;

    // Someone loses access to a company while Linear answers.
    const company = new PostgresStore(f.workspace, f.pool);
    const member = person();
    await f.join(member, "admin");
    const box = (kind: string) =>
      seal(`company-${kind}`, `${f.workspace}:linear:${kind}`);
    await f.pool.query(
      `INSERT INTO lux_linear_connections(owner,workspace_id,workspace_name,access_box,refresh_box,expires_at)
         VALUES($1,'acme','Acme',$2,$3,now()-interval '1 hour')`,
      [f.workspace, box("access"), box("refresh")],
    );
    meanwhile = async () =>
      void (await f.pool.query(
        "UPDATE lux_workspace_members SET revoked_at=now() WHERE owner=$1 AND actor=$2",
        [f.workspace, member],
      ));
    const request = new Request("https://lux.test/api/projects", {
      headers: { "x-lux-workspace": f.workspace },
    });
    await assert.rejects(
      withWorkspaceRequest(request, member, undefined, () =>
        withCustomerOperation(() => accessToken(company)),
      ),
      { status: 403 },
    );
    meanwhile = async () => {};
    // The others keep the connection: the new token was saved.
    used.length = 0;
    assert.equal(await accessToken(company), "new-company-refresh");
    assert.deepEqual(used, []);

    // The account is deleted while one request waits for Linear and another for
    // its turn.
    await connect("i");
    const saved = async () =>
      (
        await f.pool.query(
          "SELECT refresh_box FROM lux_linear_connections WHERE owner=$1",
          [owner],
        )
      ).rows[0].refresh_box;
    const before = await saved();
    used.length = 0;
    const waiting = async () =>
      (
        await f.pool.query(
          `SELECT FROM pg_locks WHERE locktype='advisory' AND NOT granted
             AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
             AND ((classid::bigint<<32)|objid::bigint)=hashtext($1)::bigint`,
          [`linear-token:${owner}`],
        )
      ).rowCount === 1;
    meanwhile = async () => {
      // The other request passed its first check and waits for its turn.
      const end = Date.now() + 5000;
      while (!(await waiting()) && Date.now() < end) await pause(10);
      assert(await waiting());
      await f.pool.query(
        "INSERT INTO lux_openai_keys(owner,value,validated,deleted_at) VALUES($1,'',false,now()) ON CONFLICT DO NOTHING",
        [owner],
      );
    };
    const both = await Promise.allSettled([read(), read()]);
    for (const one of both) {
      assert.equal(one.status, "rejected");
      assert.equal(one.status === "rejected" && one.reason.status, 403);
    }
    assert.deepEqual(used, ["i"]);
    assert.equal(await saved(), before, "A deleted account got a new token.");
    await assert.rejects(read(), { status: 403 });
    assert.deepEqual(used, ["i"]);
  } finally {
    await f.close();
  }
});
