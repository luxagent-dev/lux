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
      return { user, owner, workspace };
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

    await t.test("company invitations and shared queues", async () => {
      const { user, owner, workspace } = await account();
      const email = `${randomUUID()}@example.test`;
      const invitation = randomUUID();
      await f.pool.query(
        "INSERT INTO lux_finding_team_members(owner,user_id,email,role) VALUES('clerk:user_other',$1,$2,'member')",
        [user, email],
      );
      await f.pool.query(
        `INSERT INTO lux_workspace_invitations(id,owner,email,token_hash,created_by,expires_at,role)
         VALUES($1,$2,$3,$4,'clerk:user_owner',now()+interval '7 days','admin')`,
        [invitation, workspace, email, randomUUID()],
      );
      await f.pool.query(
        `CREATE TRIGGER refuse_membership BEFORE UPDATE ON lux_workspace_members
         FOR EACH ROW WHEN (OLD.actor='${owner}') EXECUTE FUNCTION refuse_step()`,
      );
      await assert.rejects(deleted(user), {
        message: "lux_workspace_members fails.",
      });
      assert.deepEqual(await remains(owner), [1, 0, 0, 0]);
      const result = await f.pool.query(
        `SELECT revoked_at IS NOT NULL AS cancelled,
          NOT EXISTS(SELECT 1 FROM lux_finding_team_members WHERE user_id=$2) AS left
         FROM lux_workspace_invitations WHERE id=$1`,
        [invitation, user],
      );
      assert.deepEqual(result.rows, [{ cancelled: true, left: true }]);
      await f.pool.query(
        "DROP TRIGGER refuse_membership ON lux_workspace_members",
      );
      assert.equal((await deleted(user)).status, 200);
      assert.deepEqual(await remains(owner), [0, 0, 0, 0]);
    });

    await t.test("each company and queue finishes independently", async () => {
      const { user, owner, workspace } = await account();
      const email = `${randomUUID()}@example.test`;
      const other = `workspace:${randomUUID()}`;
      const [first, second] = [workspace, other].sort();
      await f.pool.query(
        "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Other','clerk:user_owner')",
        [other],
      );
      await f.pool.query(
        "INSERT INTO lux_workspace_members(id,owner,actor,email,role) VALUES($1,$2,$3,$4,'admin')",
        [randomUUID(), other, owner, email],
      );
      await f.pool.query(
        "INSERT INTO lux_finding_team_members(owner,user_id,email,role) VALUES('clerk:user_other',$1,$2,'member')",
        [user, email],
      );
      const invite = (company: string, id: string) =>
        f.pool.query(
          `INSERT INTO lux_workspace_invitations(id,owner,email,token_hash,created_by,expires_at,role)
         VALUES($1,$2,$3,$4,'clerk:user_owner',now()+interval '7 days','admin')`,
          [id, company, email, randomUUID()],
        );
      const old = randomUUID();
      await invite(first!, old);
      await invite(second!, randomUUID());
      await f.pool.query(
        `CREATE TRIGGER refuse_invitation BEFORE UPDATE ON lux_workspace_invitations
         FOR EACH ROW WHEN (OLD.owner='${first}') EXECUTE FUNCTION refuse_step()`,
      );
      await assert.rejects(deleted(user), {
        message: "lux_workspace_invitations fails.",
      });
      const open = async () =>
        (
          await f.pool.query(
            "SELECT id FROM lux_workspace_invitations WHERE email=$1 AND revoked_at IS NULL",
            [email],
          )
        ).rows;
      assert.deepEqual(await open(), [{ id: old }]);
      assert.equal(
        (
          await f.pool.query(
            "SELECT 1 FROM lux_finding_team_members WHERE user_id=$1",
            [user],
          )
        ).rowCount,
        0,
      );
      await f.pool.query(
        "DROP TRIGGER refuse_invitation ON lux_workspace_invitations",
      );
      const fresh = randomUUID();
      await invite(first!, fresh);
      for (let i = 0; i < 2; i++) {
        assert.equal((await deleted(user)).status, 200);
        assert.deepEqual(await open(), [{ id: fresh }]);
      }
    });

    await t.test("two companies and two shared queues", async () => {
      const { user, owner, workspace } = await account();
      const other = `workspace:${randomUUID()}`;
      const [first, second] = [workspace, other].sort();
      const email = `${user}@example.test`;
      await f.pool.query(
        "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Other','clerk:user_owner')",
        [other],
      );
      await f.pool.query(
        "INSERT INTO lux_workspace_members(id,owner,actor,role) VALUES($1,$2,$3,'admin')",
        [randomUUID(), other, owner],
      );
      for (const company of [first, second])
        await f.pool.query(
          `INSERT INTO lux_workspace_invitations(id,owner,email,token_hash,created_by,expires_at,role)
           VALUES($1,$2,$3,$4,'clerk:user_owner',now()+interval '7 days','admin')`,
          [randomUUID(), company, email, randomUUID()],
        );
      for (const queue of ["clerk:user_one", "clerk:user_two"])
        await f.pool.query(
          "INSERT INTO lux_finding_team_members(owner,user_id,email,role) VALUES($1,$2,$3,'member')",
          [queue, user, email],
        );
      // Both memberships are still active when the account step starts.
      // Use a sequence since the queues can be read in either order.
      await f.pool.query(`
        CREATE TRIGGER hold_members BEFORE UPDATE ON lux_workspace_members
          FOR EACH ROW WHEN (OLD.actor='${owner}') EXECUTE FUNCTION refuse_step();
        CREATE TRIGGER hold_first BEFORE UPDATE ON lux_workspace_invitations
          FOR EACH ROW WHEN (OLD.owner='${first}') EXECUTE FUNCTION refuse_step();
        CREATE SEQUENCE queue_order;
        CREATE TRIGGER hold_queue BEFORE DELETE ON lux_finding_team_members
          FOR EACH ROW WHEN (OLD.user_id='${user}' AND nextval('queue_order')=1) EXECUTE FUNCTION refuse_step()`);
      await assert.rejects(deleted(user), {
        message: "lux_workspace_members fails.",
      });
      assert.deepEqual(await remains(owner), [2, 0, 0, 0]);
      const pending = await f.pool.query(
        "SELECT owner FROM lux_workspace_invitations WHERE email=$1 AND revoked_at IS NULL",
        [email],
      );
      assert.deepEqual(pending.rows, [{ owner: first }]);
      const queues = () =>
        f.pool.query(
          "SELECT owner FROM lux_finding_team_members WHERE user_id=$1",
          [user],
        );
      assert.equal((await queues()).rowCount, 1);
      await f.pool.query(`DROP TRIGGER hold_members ON lux_workspace_members;
        DROP TRIGGER hold_first ON lux_workspace_invitations;
        DROP TRIGGER hold_queue ON lux_finding_team_members;
        DROP SEQUENCE queue_order`);
      assert.equal((await deleted(user)).status, 200);
      assert.equal((await queues()).rowCount, 0);
      assert.deepEqual(await remains(owner), [0, 0, 0, 0]);
    });

    await t.test("company and queue invitations between messages", async () => {
      const { user, owner, workspace } = await account();
      const email = `${user}@example.test`;
      await f.pool.query(
        "UPDATE lux_workspace_members SET email=$1 WHERE actor=$2",
        [email, owner],
      );
      await f.pool.query(
        "INSERT INTO lux_finding_team_members(owner,user_id,email,role) VALUES('clerk:user_other',$1,$2,'member')",
        [user, email],
      );
      const invite = async () => {
        const id = randomUUID();
        await f.pool.query(
          `INSERT INTO lux_workspace_invitations(id,owner,email,token_hash,created_by,expires_at,role)
           VALUES($1,$2,$3,$4,'clerk:user_owner',now()+interval '7 days','admin')`,
          [id, workspace, email, randomUUID()],
        );
        await f.pool.query(
          `INSERT INTO lux_finding_team_invites(id,owner,email,token_hash,created_by,expires_at,role)
           VALUES($1,$2,$3,$4,'user_owner',now()+interval '7 days','member')`,
          [id, workspace, email, randomUUID()],
        );
        return id;
      };
      const open = async () =>
        (
          await f.pool.query(
            `SELECT id FROM lux_workspace_invitations WHERE email=$1 AND revoked_at IS NULL
         UNION ALL SELECT id FROM lux_finding_team_invites WHERE email=$1 AND cancelled_at IS NULL`,
            [email],
          )
        ).rows;
      await f.pool
        .query(`CREATE TRIGGER hold_company BEFORE UPDATE ON lux_workspace_members
          FOR EACH ROW WHEN (OLD.actor='${owner}') EXECUTE FUNCTION refuse_step()`);
      await invite();
      await assert.rejects(deleted(user), {
        message: "lux_workspace_members fails.",
      });
      assert.deepEqual(await open(), []);
      const id = await invite();
      await f.pool.query("DROP TRIGGER hold_company ON lux_workspace_members");
      assert.equal((await deleted(user)).status, 200);
      assert.deepEqual(await open(), [{ id }, { id }]);
    });

    await t.test(
      "the inbox follows the person in a company workspace",
      async () => {
        const { user, owner, workspace } = await account();
        const finding = randomUUID();
        await f.pool.query(
          "INSERT INTO lux_finding_team_members(owner,user_id,email,role) VALUES('clerk:user_other',$1,$2,'member')",
          [user, `${user}@example.test`],
        );
        await f.pool.query(
          `INSERT INTO lux_records(owner,kind,id,data) VALUES('clerk:user_other','finding',$1,'{"title":"Shared finding"}')`,
          [finding],
        );
        const inbox = async () => {
          await f.pool.query(
            "INSERT INTO lux_finding_notifications(owner,id,recipient_user_id,finding_id,actor_user_id,kind) VALUES('clerk:user_other',$1,$2,$3,'user_other','updated')",
            [randomUUID(), user, finding],
          );
          const response = await f.call(
            user,
            "/findings/notifications",
            "GET",
            undefined,
            workspace,
          );
          assert.equal(response.status, 200);
          return response.data;
        };
        assert.equal((await inbox())[0].title, "Shared finding");
        await f.pool
          .query(`CREATE TRIGGER wait_membership BEFORE UPDATE ON lux_workspace_members FOR EACH ROW WHEN (OLD.actor='${owner}') EXECUTE FUNCTION refuse_step();
        CREATE TRIGGER wait_queue BEFORE DELETE ON lux_finding_team_members FOR EACH ROW WHEN (OLD.user_id='${user}') EXECUTE FUNCTION refuse_step()`);
        await assert.rejects(deleted(user), {
          message: "lux_workspace_members fails.",
        });
        assert.deepEqual(await inbox(), []);
        await f.pool.query(
          "DROP TRIGGER wait_membership ON lux_workspace_members; DROP TRIGGER wait_queue ON lux_finding_team_members",
        );
        assert.equal((await deleted(user)).status, 200);
      },
    );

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
