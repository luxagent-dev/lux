// Failures: a change in the account waits while Linear renews a token; requests
// that come together renew it more than once, and Linear then drops the
// connection; a renewal inside a transaction and one outside wait for each other
// forever; a token that someone connected meanwhile is replaced by the older one;
// a removed connection gives a token; a deleted account reaches Linear.
import test from "node:test";
import assert from "node:assert/strict";
import { accountFree } from "./account-free.ts";
import { pageFixture, person } from "./page-fixture.ts";
import { accessToken } from "../src/linear.ts";
import { PostgresStore } from "../src/postgres.ts";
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

    await connect("g");
    used.length = 0;
    await f.pool.query(
      "INSERT INTO lux_openai_keys(owner,value,validated,deleted_at) VALUES($1,'',false,now())",
      [owner],
    );
    await assert.rejects(read(), { status: 403 });
    assert.deepEqual(used, []);
  } finally {
    await f.close();
  }
});
