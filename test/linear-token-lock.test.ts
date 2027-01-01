// Failures: reading from Linear waits while other work holds the account; an
// expired token is refreshed more than once by requests that come together, and
// Linear then drops the connection; a refreshed token is not saved; a deleted
// account or one without a connection reaches Linear.
import test from "node:test";
import assert from "node:assert/strict";
import { pageFixture, person } from "./page-fixture.ts";
import { queryWaits } from "./query-waits.ts";
import { accessToken } from "../src/linear.ts";
import { PostgresStore } from "../src/postgres.ts";
import { seal } from "../src/secrets.ts";

test("a current Linear token is read without the account lock", async (t) => {
  const f = await pageFixture();
  process.env.LINEAR_CLIENT_ID = "test-client";
  let refreshes = 0,
    status = 200;
  t.mock.method(
    globalThis,
    "fetch",
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      assert.equal(request.url, "https://api.linear.app/oauth/token");
      const body = new URLSearchParams(await request.text());
      assert.equal(body.get("refresh_token"), `refresh-${refreshes++}`);
      await new Promise((done) => setTimeout(done, 50));
      return Response.json(
        {
          access_token: `access-${refreshes}`,
          refresh_token: `refresh-${refreshes}`,
          expires_in: 3600,
          token_type: "Bearer",
        },
        { status },
      );
    },
  );
  const owner = person();
  const store = new PostgresStore(owner, f.pool);
  const expire = (interval: string) =>
    f.pool.query(
      "UPDATE lux_linear_connections SET expires_at=now()+$2::interval WHERE owner=$1",
      [owner, interval],
    );
  try {
    await assert.rejects(accessToken(store), {
      message: "Connect Linear in Settings first.",
      status: 409,
    });
    await f.pool.query(
      `INSERT INTO lux_linear_connections(owner,workspace_id,workspace_name,access_box,refresh_box,expires_at)
       VALUES($1,'acme','Acme',$2,$3,now()+interval '1 day')`,
      [
        owner,
        seal("access-0", `${owner}:linear:access`),
        seal("refresh-0", `${owner}:linear:refresh`),
      ],
    );
    assert.equal(await accessToken(store), "access-0");
    const { waits } = await queryWaits(t, () => accessToken(store));

    // Other work in the account, such as the start of a run, holds its lock.
    const held = await f.db.pool.connect();
    let free: string | undefined;
    try {
      await held.query("BEGIN");
      await held.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        owner,
      ]);
      const reading = accessToken(store);
      free = await Promise.race([
        reading,
        new Promise<undefined>((done) => setTimeout(done, 3000)),
      ]);
      await held.query("ROLLBACK");
      assert.equal(await reading, "access-0");
    } finally {
      held.release();
    }

    // Requests that come together refresh an old token once.
    await expire("30 seconds");
    assert.deepEqual(
      await Promise.all([1, 2, 3].map(() => accessToken(store))),
      ["access-1", "access-1", "access-1"],
    );
    assert.equal(refreshes, 1);
    assert.equal(await accessToken(store), "access-1");
    await expire("-1 day");
    status = 400;
    await assert.rejects(accessToken(store), {
      message: "Reconnect Linear in Settings.",
      status: 409,
    });
    status = 200;
    refreshes = 1;
    assert.equal(await accessToken(store), "access-2");

    await f.pool.query(
      "INSERT INTO lux_openai_keys(owner,value,validated,deleted_at) VALUES($1,'',false,now())",
      [owner],
    );
    await assert.rejects(accessToken(store), { status: 403 });
    assert.equal(refreshes, 2);
    assert.equal(free, "access-0", "The token waited for the account.");
    assert.equal(waits, 1);
  } finally {
    await f.close();
  }
});
