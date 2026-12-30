// Failures: removing a person looks up their account again for every findings
// queue they joined; they stay in a queue, or keep its alerts, invitations or
// assignments; an address that another member still has stops getting alerts;
// one queue that fails keeps them in the others.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pageFixture, person } from "./page-fixture.ts";
import { queryWaits } from "./query-waits.ts";
import {
  leaveFindingQueues,
  removeFindingTeamMember,
} from "../src/finding-queue.ts";
import { PostgresStore } from "../src/postgres.ts";

const QUEUES = 12;

test(
  "leaving findings queues looks the person up once",
  { timeout: 120000 },
  async (t) => {
    const f = await pageFixture();
    Object.assign(process.env, {
      LUX_IDENTITY: "local",
      LUX_OWNER_EMAIL: "owner@example.test",
      LUX_OWNER_PASSWORD: "a long enough password",
    });
    try {
      const queues = Array.from({ length: QUEUES }, person);
      const joined = async () => {
        const id = randomUUID();
        const email = `${id.slice(0, 8)}@example.test`;
        await f.pool.query(
          "INSERT INTO lux_local_people(id,email,sign_in_revision) VALUES($1,$2,$3)",
          [id, email, randomUUID()],
        );
        for (const owner of queues) {
          await f.pool.query(
            "INSERT INTO lux_finding_team_members(owner,user_id,email,role) VALUES($1,$2,$3,'member')",
            [owner, id, email],
          );
          const alert = randomUUID();
          await f.pool.query(
            `INSERT INTO lux_alert_recipients(id,owner,email,token_hash,created_by,emailed_for,expires_at,confirmed_at)
             VALUES($1,$2,$3,$4,$2,$2,now()+interval '1 day',now())`,
            [alert, owner, email, randomUUID()],
          );
          await f.pool.query(
            "INSERT INTO lux_webhooks(id,owner,kind,target_box,secret_box) VALUES($1,$2,'recipient','{}','{}')",
            [alert, owner],
          );
          await f.save("finding", { assigneeId: id, title: "Bug" }, owner);
        }
        return { id, email };
      };
      const left = async ({ id, email }: { id: string; email: string }) =>
        (
          await f.pool.query(
            `SELECT (SELECT count(*)::int FROM lux_finding_team_members WHERE user_id=$1) AS queues,
              (SELECT count(*)::int FROM lux_alert_recipients WHERE email=$2 AND removed_at IS NULL) AS alerts,
              (SELECT count(*)::int FROM lux_records WHERE kind='finding' AND data->>'assigneeId'=$1) AS assigned`,
            [id, email],
          )
        ).rows[0];

      const ann = await joined();
      const bob = await joined();
      assert.deepEqual(await left(ann), {
        queues: QUEUES,
        alerts: QUEUES,
        assigned: QUEUES,
      });
      const store = new PostgresStore(`local:${ann.id}`, f.pool);
      const { statements } = await queryWaits(
        t,
        () => leaveFindingQueues(store, ann.id, "lux"),
        0,
      );
      const lookups = statements.filter((sql) =>
        sql.startsWith("SELECT * FROM lux_local_people"),
      ).length;
      assert(lookups <= 2, `${lookups} lookups`);
      assert.deepEqual(await left(ann), { queues: 0, alerts: 0, assigned: 0 });
      assert.equal((await left(bob)).queues, QUEUES);

      // Someone else in the first queue uses the same address.
      await f.pool.query(
        "INSERT INTO lux_finding_team_members(owner,user_id,email,role) VALUES($1,$2,$3,'member')",
        [queues[0], randomUUID(), bob.email],
      );
      await f.pool.query(
        `CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN RAISE EXCEPTION 'Refused'; END $$`,
      );
      await f.pool.query(
        `CREATE TRIGGER refuse BEFORE DELETE ON lux_finding_team_members
         FOR EACH ROW WHEN (OLD.owner='${queues[3]}') EXECUTE FUNCTION refuse()`,
      );
      await assert.rejects(leaveFindingQueues(store, bob.id, "lux"), /Refused/);
      assert.deepEqual(await left(bob), { queues: 1, alerts: 2, assigned: 1 });
      // One queue at a time still looks the person up itself, so alerts to the
      // address they use now stop too.
      const moved = `new-${bob.email}`;
      await f.pool.query("UPDATE lux_local_people SET email=$2 WHERE id=$1", [
        bob.id,
        moved,
      ]);
      await f.pool.query(
        "UPDATE lux_alert_recipients SET email=$2 WHERE owner=$1 AND email=$3",
        [queues[3], moved, bob.email],
      );
      await f.pool.query("DROP TRIGGER refuse ON lux_finding_team_members");
      await removeFindingTeamMember(
        new PostgresStore(queues[3]!, f.pool),
        bob.id,
        "lux",
      );
      assert.deepEqual(await left(bob), { queues: 0, alerts: 1, assigned: 0 });
      assert.equal((await left({ id: bob.id, email: moved })).alerts, 0);
    } finally {
      t.mock.restoreAll();
      delete process.env.LUX_IDENTITY;
      await f.close();
    }
  },
);
