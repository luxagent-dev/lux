// Failures: nothing else in the account can save while Linear answers a
// disconnect; a connection that is made again, or gets new sign-ins, during
// that wait is deleted though Linear never revoked it; the connection goes away
// when Linear refuses; a second disconnect says that it worked.
import test from "node:test";
import assert from "node:assert/strict";
import { pageFixture, person } from "./page-fixture.ts";
import { installLinearFixture } from "./linear-fixture.ts";
import { seal } from "../src/secrets.ts";

test(
  "disconnecting Linear leaves the account free while Linear answers",
  { timeout: 120000 },
  async () => {
    const f = await pageFixture();
    const owner = person();
    const linear = await installLinearFixture({
      pool: f.pool,
      owner,
    } as Parameters<typeof installLinearFixture>[0]);
    const transport = globalThis.fetch;
    const locked: boolean[] = [];
    const revoked: string[] = [];
    let during: undefined | (() => Promise<unknown>);
    let status = 200;
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      assert.equal(request.url, "https://api.linear.app/oauth/revoke");
      // Both sign-ins are revoked at once, so these checks must not block each other.
      const { rows } = await f.db.pool.query(
        "SELECT NOT pg_try_advisory_xact_lock_shared(hashtextextended($1,0)) AS locked",
        [owner],
      );
      locked.push(rows[0].locked);
      const work = during;
      during = undefined;
      if (!rows[0].locked) await work?.();
      const body = new URLSearchParams(await request.text());
      revoked.push(`${body.get("token_type_hint")} ${body.get("token")}`);
      return new Response(null, { status });
    };
    const renew = (access: string, refresh: string) =>
      f.pool.query(
        "UPDATE lux_linear_connections SET access_box=$2,refresh_box=$3 WHERE owner=$1",
        [
          owner,
          seal(access, `${owner}:linear:access`),
          seal(refresh, `${owner}:linear:refresh`),
        ],
      );
    const connected = async () =>
      (
        await f.pool.query(
          "SELECT 1 FROM lux_linear_connections WHERE owner=$1",
          [owner],
        )
      ).rowCount === 1;
    const disconnect = () =>
      f.open("/integrations/linear", { actor: owner, owner, method: "DELETE" });
    try {
      await renew("access-1", "refresh-1");
      status = 503;
      await assert.rejects(disconnect(), { status: 502 });
      assert.equal(await connected(), true);
      status = 200;

      // Another request gets new sign-ins while Linear revokes the old ones.
      for (const kind of ["access", "refresh"]) {
        during = () =>
          f.pool.query(
            `UPDATE lux_linear_connections SET ${kind}_box=$2 WHERE owner=$1`,
            [owner, seal(`${kind}-2`, `${owner}:linear:${kind}`)],
          );
        await assert.rejects(disconnect(), { status: 409 });
        assert.equal(await connected(), true);
      }

      revoked.length = 0;
      assert.deepEqual(await (await disconnect()).json(), { connected: false });
      assert.deepEqual(revoked.sort(), [
        "access_token access-2",
        "refresh_token refresh-2",
      ]);
      assert.equal(await connected(), false);
      const asked = locked.length;
      await assert.rejects(disconnect(), { status: 404 });
      assert.equal(locked.length, asked);
      assert(!locked.includes(true), "the account was locked");
    } finally {
      globalThis.fetch = transport;
      linear.restore();
      await f.close();
    }
  },
);
