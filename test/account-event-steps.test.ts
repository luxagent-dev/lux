// Checks the steps of an account event, and that a repeated message is safe.
import { deletedAccounts } from "./clerk-accounts.ts";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test from "node:test";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { PostgresStore } from "../src/postgres.ts";
import { seal } from "../src/secrets.ts";

test(
  "each step of an account event can be repeated",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    process.env.CLERK_WEBHOOK_SIGNING_SECRET = `whsec_${Buffer.alloc(32, 3).toString("base64")}`;
    const f = await enterpriseFixture("account-event-steps");
    const { clerkWebhook } = await import("../src/clerk-webhook.ts");
    t.after(() => f.close());
    await f.pool.query(
      `CREATE FUNCTION refuse_step() RETURNS trigger LANGUAGE plpgsql AS
       $$ BEGIN RAISE EXCEPTION '% fails.', TG_TABLE_NAME; END $$`,
    );

    const deleted = (user: string) => {
      const body = JSON.stringify({
        type: "user.deleted",
        data: { id: user, deleted: true },
      });
      const id = randomUUID();
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = createHmac("sha256", Buffer.alloc(32, 3))
        .update(`${id}.${timestamp}.${body}`)
        .digest("base64");
      return clerkWebhook(
        new Request("https://lux.example.test/api/clerk-webhook", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "svix-id": id,
            "svix-timestamp": timestamp,
            "svix-signature": `v1,${signature}`,
          },
          body,
        }),
      );
    };
    const account = async () => {
      const user = `user_${randomUUID().replaceAll("-", "")}`;
      const { owner } = new PostgresStore(`clerk:${user}`, f.pool);
      const workspace = `workspace:${randomUUID()}`;
      await f.pool.query(
        "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Acme','clerk:user_owner')",
        [workspace],
      );
      await f.pool.query(
        "INSERT INTO lux_workspace_members(id,owner,actor,role) VALUES($1,$2,$3,'admin')",
        [randomUUID(), workspace, owner],
      );
      await f.pool.query(
        "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
        [owner, seal("sk-test-steps", `${owner}:openai`)],
      );
      await f.pool.query(
        "INSERT INTO lux_customer_tokens(id,owner,name,token_hash,scopes,expires_at) VALUES($1,$2,'CI',$3,ARRAY['read'],now()+interval '1 day')",
        [randomUUID(), owner, randomUUID()],
      );
      await f.pool.query(
        "INSERT INTO lux_webhooks(id,owner,kind,target_box) VALUES($1,$2,'automation','target')",
        [randomUUID(), owner],
      );
      deletedAccounts.add(user);
      return { user, owner };
    };
    // Company memberships, keys in use, tokens and alert destinations.
    const remains = async (owner: string) =>
      (
        await f.pool.query(
          `SELECT ARRAY[
            (SELECT count(*) FROM lux_workspace_members WHERE actor=$1 AND revoked_at IS NULL),
            (SELECT count(*) FROM lux_openai_keys WHERE owner=$1 AND deleted_at IS NULL),
            (SELECT count(*) FROM lux_customer_tokens WHERE owner=$1 AND revoked_at IS NULL),
            (SELECT count(*) FROM lux_webhooks WHERE owner=$1)
          ]::int[] AS n`,
          [owner],
        )
      ).rows[0].n as number[];

    for (const { table, column, left } of [
      { table: "lux_workspace_members", column: "actor", left: [1, 0, 0, 0] },
      { table: "lux_openai_keys", column: "owner", left: [0, 1, 1, 1] },
    ])
      await t.test(table, async () => {
        const { user, owner } = await account();
        assert.deepEqual(await remains(owner), [1, 1, 1, 1]);
        await f.pool.query(
          `CREATE TRIGGER refuse_step BEFORE UPDATE ON ${table}
           FOR EACH ROW WHEN (OLD.${column}='${owner}') EXECUTE FUNCTION refuse_step()`,
        );
        // An error makes the sender repeat the message.
        await assert.rejects(deleted(user), { message: `${table} fails.` });
        assert.deepEqual(await remains(owner), left);
        await f.pool.query(`DROP TRIGGER refuse_step ON ${table}`);
        assert.equal((await deleted(user)).status, 200);
        assert.deepEqual(await remains(owner), [0, 0, 0, 0]);
      });
  },
);
