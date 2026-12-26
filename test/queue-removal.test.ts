// Checks who can remove a member from a findings queue, and what changes for that
// member, on both kinds of server.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { savedAddresses } from "./clerk-accounts.ts";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { installLinearFixture } from "./linear-fixture.ts";
import { changeRecipientLink } from "../src/alert-recipients.ts";
import { csrf, failure, hostedAPI } from "../src/hosted-api.ts";
import { customerRequest, sessionRequest } from "../src/customer-requests.ts";
import { authenticateCustomer, createToken } from "../src/customer-access.ts";
import { callCustomerTool } from "../src/customer-mcp.ts";
import { dispatch } from "../src/dispatch.ts";
import { projectSchema } from "../src/domain.ts";
import { closeFindingQueue, updateFindingQueue } from "../src/finding-queue.ts";
import {
  createAccountFromInvitation,
  listPeople,
  readSession,
  removePerson,
  signIn,
} from "../src/local-accounts.ts";
import { PostgresStore } from "../src/postgres.ts";
import { digest } from "../src/secrets.ts";

const PASSWORD = "a long enough password";
const settings = {
  LUX_IDENTITY: "local",
  LUX_OWNER_EMAIL: "owner@example.test",
  LUX_OWNER_PASSWORD: PASSWORD,
};

test(
  "removing a member from findings queues",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const f = await enterpriseFixture("queue-removal");
    t.after(() => f.close());
    const finding = async (store: PostgresStore) => {
      const project = await store.insert(
        "project",
        projectSchema.parse({ origin: "https://shop.example.test" }),
      );
      const id = randomUUID();
      await store.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'finding',$2,$3)",
        [
          store.owner,
          id,
          JSON.stringify({
            id,
            projectId: project.id,
            runId: randomUUID(),
            title: "Cart total is wrong",
            surface: "Cart",
            expected: "One price",
            actual: "Two prices",
            severity: "high",
            status: "confirmed",
            evidenceIds: [],
            createdAt: new Date().toISOString(),
          }),
        ],
      );
      return id;
    };

    // People who get the queue's alerts by email, each with a waiting alert.
    const alerts = async (store: PostgresStore, ...emails: string[]) => {
      for (const email of emails) {
        const id = randomUUID();
        await f.pool.query(
          `INSERT INTO lux_alert_recipients(id,owner,email,token_hash,created_by,emailed_for,expires_at,confirmed_at)
           VALUES($1,$2,$3,$4,$2,$2,now()+interval '1 day',now())`,
          [id, store.owner, email, randomUUID()],
        );
        await f.pool.query(
          "INSERT INTO lux_webhooks(id,owner,kind,target_box,secret_box) VALUES($1,$2,'recipient','{}','{}')",
          [id, store.owner],
        );
      }
    };
    const alerted = async (store: PostgresStore) => {
      const { rows } = await f.pool.query(
        `SELECT r.email FROM lux_alert_recipients r JOIN lux_webhooks w USING(id,owner)
         WHERE r.owner=$1 AND r.removed_at IS NULL ORDER BY r.email`,
        [store.owner],
      );
      const { rowCount } = await f.pool.query(
        "SELECT 1 FROM lux_webhooks WHERE owner=$1 AND kind='recipient'",
        [store.owner],
      );
      assert.equal(rowCount, rows.length);
      return rows.map((row) => row.email as string);
    };

    // Starts a removal and then a change while the queue is locked.
    const atOnce = async <T>(
      queue: PostgresStore,
      removal: () => Promise<{ status: number }>,
      change: () => Promise<T>,
    ) => {
      const lock = await f.pool.connect();
      const waiting = async (count: number) => {
        for (let tries = 0; tries < 200; tries++) {
          const { rows } = await f.pool.query(
            `SELECT count(*)::int AS n FROM pg_locks l JOIN pg_database d ON d.oid=l.database
             WHERE l.locktype='advisory' AND NOT l.granted AND d.datname=current_database()`,
          );
          if (rows[0].n === count) return;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        assert.fail("No request waited.");
      };
      try {
        await lock.query("BEGIN");
        await lock.query(
          "SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
          [`lux-finding-queue:${queue.owner}`],
        );
        const removed = removal();
        await waiting(1);
        const changed = change();
        await waiting(2);
        await lock.query("COMMIT");
        assert.equal((await removed).status, 200);
        return await changed;
      } finally {
        lock.release(true);
      }
    };

    await t.test("a self-hosted server", async () => {
      Object.assign(process.env, settings);
      try {
        const queue = new PostgresStore("local:owner", f.pool);
        const item = `/findings/${await finding(queue)}/queue`;
        const request = (
          actor: string,
          path: string,
          method: string,
          body: unknown,
          token?: string,
        ) =>
          new Request(
            `${process.env.APP_ORIGIN}/api${token ? "/v1" : ""}${path}`,
            {
              method,
              headers: {
                origin: process.env.APP_ORIGIN!,
                "content-type": "application/json",
                "x-lux-csrf": csrf(actor),
                ...(method === "POST"
                  ? { "idempotency-key": randomUUID() }
                  : {}),
                ...(token ? { authorization: `Bearer ${token}` } : {}),
              },
              ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            },
          );
        const answer = async (work: () => Promise<Response>) => {
          const response = await work().catch(failure);
          return { status: response.status, data: await response.json() };
        };
        // A browser request, with the person its cookie names now.
        const browse = async (
          cookie: string,
          path: string,
          method = "GET",
          body?: unknown,
        ) => {
          const person = await readSession(cookie);
          if (!person) return { status: 401, data: undefined };
          const actor = `local:${person.personId}`;
          const email = (
            await f.pool.query(
              "SELECT email FROM lux_local_people WHERE id::text=$1",
              [person.personId],
            )
          ).rows[0]?.email;
          return answer(() =>
            sessionRequest(
              request(actor, path, method, body),
              actor,
              (buffered, store) =>
                hostedAPI(buffered, actor, undefined, store, {
                  userId: person.personId,
                  email: email ?? settings.LUX_OWNER_EMAIL,
                }),
              person.sessionId,
            ),
          );
        };
        const withToken = (
          token: string,
          path: string,
          method = "GET",
          body?: unknown,
        ) =>
          answer(async () => {
            const sent = request("local:owner", path, method, body, token);
            const access = await authenticateCustomer(sent);
            return customerRequest(sent, access, (buffered, store) =>
              hostedAPI(buffered, access.owner, access, store),
            );
          });
        const token = async (id: string, ...scopes: string[]) =>
          (
            await createToken(new PostgresStore(`local:${id}`, f.pool), {
              name: "CI",
              scopes,
              expiresInDays: 1,
            })
          ).token as string;
        const owner = (await signIn(settings.LUX_OWNER_EMAIL, PASSWORD)).value;
        const invite = (email: string, role = "member") =>
          browse(owner, "/findings/team/invites", "POST", { email, role });
        // Somebody who joins through the queue's link, and is assigned a finding.
        const join = async (email: string, role?: string) => {
          const made = await invite(email, role);
          assert.equal(made.status, 201, JSON.stringify(made.data));
          const link = new URL(made.data.inviteUrl).searchParams.get("token")!;
          const { value: cookie } = await createAccountFromInvitation(
            "findingInvite",
            link,
            PASSWORD,
          );
          const id = (await readSession(cookie))!.personId;
          const accepted = await browse(
            cookie,
            "/findings/team/invites/accept",
            "POST",
            { token: link },
          );
          assert.equal(accepted.status, 200);
          const assigned = await browse(owner, item, "PUT", { assigneeId: id });
          assert.equal(assigned.status, 200);
          return { id, cookie, token: await token(id, "read", "write") };
        };
        const reads = async (
          call: (
            path: string,
            method?: string,
            body?: unknown,
          ) => Promise<{ status: number; data: any }>,
        ) => {
          const queues = await call("/findings/workspaces");
          const inbox = await call("/findings/notifications");
          return [
            queues.data?.some?.(
              (entry: { owner: string }) => entry.owner === queue.owner,
            ),
            inbox.data?.length,
            (await call("/findings/team?workspaceOwner=local:owner")).status,
            (await call(item)).status,
            (await call(item, "PUT", { note: randomUUID() })).status,
          ];
        };
        const views = async (person: { cookie: string; token: string }) => [
          await reads((...values) => browse(person.cookie, ...values)),
          await reads((...values) => withToken(person.token, ...values)),
        ];
        const member = [true, 1, 200, 200, 200];
        const nobody = [false, 0, 403, 404, 404];
        const signedOut = [undefined, undefined, 401, 401, 401];
        // Nothing in the queue points to this person any more.
        const gone = async (id: string) => {
          await browse(owner, item, "PUT", { priority: "urgent" });
          await browse(owner, item, "PUT", { priority: "low" });
          const team = await browse(owner, "/findings/team");
          assert(!JSON.stringify(team.data).includes(id));
          const { rows } = await f.pool.query(
            `SELECT (SELECT count(*)::int FROM lux_finding_notifications WHERE recipient_user_id=$1) AS notifications,
              (SELECT count(*)::int FROM lux_records WHERE kind='finding' AND data->>'assigneeId'=$1) AS assigned`,
            [id],
          );
          assert.deepEqual(rows[0], { notifications: 0, assigned: 0 });
          const again = await browse(owner, item, "PUT", { assigneeId: id });
          assert.equal(again.status, 400);
        };

        const bob = await join("bob@example.test");
        await alerts(queue, "bob@example.test", "fay@example.test");
        assert.deepEqual(await views(bob), [member, member]);
        const path = (id: string) => `/findings/team/members/${id}`;
        const other = await join("other@example.test");
        // Only an administrator of the queue removes people, and a token needs
        // the cleanup permission.
        const shared = "?workspaceOwner=local:owner";
        for (const [call, status] of [
          [browse(bob.cookie, path(other.id) + shared, "DELETE"), 403],
          [browse(bob.cookie, path(other.id), "DELETE"), 404],
          [browse(owner, path("owner"), "DELETE"), 409],
          [browse(owner, path(randomUUID()), "DELETE"), 404],
          [browse(owner, path("user_1"), "DELETE"), 404],
          [
            withToken(
              await token("owner", "read", "write"),
              path(bob.id),
              "DELETE",
            ),
            403,
          ],
        ] as const)
          assert.equal((await call).status, status);
        assert.equal((await views(bob))[0]![0], true);

        // The Remove button, while Bob is signed in.
        const removed = await browse(owner, path(bob.id), "DELETE");
        assert.deepEqual(removed, { status: 200, data: { removed: true } });
        assert.deepEqual(await views(bob), [nobody, nobody]);
        await gone(bob.id);
        assert.deepEqual(await alerted(queue), ["fay@example.test"]);

        // Another member has the same address.
        await alerts(queue, "other@example.test");
        const sharing = randomUUID();
        await f.pool.query(
          "INSERT INTO lux_finding_team_members(owner,user_id,email,role) VALUES($1,$2,'Other@example.test','member')",
          [queue.owner, sharing],
        );

        // The same with a token, and by another administrator of the queue.
        const cleanup = await token("owner", "read", "cleanup");
        assert.equal(
          (await withToken(cleanup, path(other.id), "DELETE")).status,
          200,
        );
        assert.deepEqual(await views(other), [nobody, nobody]);
        await gone(other.id);
        assert.deepEqual(await alerted(queue), [
          "fay@example.test",
          "other@example.test",
        ]);
        assert.equal(
          (await browse(owner, path(sharing), "DELETE")).status,
          200,
        );
        assert.deepEqual(await alerted(queue), ["fay@example.test"]);
        const fay = await join("fay@example.test");
        const agent = await callCustomerTool(
          "lux_delete_findings_team_members_by_user_id",
          { userId: fay.id },
          await authenticateCustomer(
            request("local:owner", "", "GET", undefined, cleanup),
          ),
        );
        assert.match(JSON.stringify(agent.content), /removed/);
        assert.deepEqual(await views(fay), [nobody, nobody]);
        // A member can leave without being an administrator, but the owner can't.
        const leave = (cookie: string) =>
          browse(cookie, `/findings/team/leave${shared}`, "POST", {});
        const gus = await join("gus@example.test");
        const stays = await join("stays@example.test");
        assert.deepEqual(await leave(gus.cookie), {
          status: 200,
          data: { removed: true },
        });
        assert.deepEqual(await views(gus), [nobody, nobody]);
        await gone(gus.id);
        assert.equal((await leave(gus.cookie)).status, 403);
        assert.equal((await leave(owner)).status, 409);
        assert.equal((await views(stays))[0]![0], true);
        const admin = await join("admin@example.test", "admin");
        const cat = await join("cat@example.test");
        assert.equal(
          (await browse(admin.cookie, path(cat.id) + shared, "DELETE")).status,
          200,
        );
        assert.deepEqual(await views(cat), [nobody, nobody]);

        // Removed from the server, as a member of two queues.
        const dan = await join("dan@example.test");
        const second = new PostgresStore(`local:${admin.id}`, f.pool);
        await f.pool.query(
          "INSERT INTO lux_finding_team_members(owner,user_id,email,role) VALUES($1,$2,'dan@example.test','member')",
          [second.owner, dan.id],
        );
        await alerts(queue, "Dan@example.test");
        await alerts(second, "dan@example.test", "guest@example.test");
        await removePerson(dan.id);
        assert.deepEqual(await alerted(queue), []);
        assert.deepEqual(await alerted(second), ["guest@example.test"]);
        assert.deepEqual(await views(dan), [signedOut, signedOut]);
        await gone(dan.id);
        const joined = async (id: string) =>
          (
            await f.pool.query(
              "SELECT 1 FROM lux_finding_team_members WHERE user_id=$1",
              [id],
            )
          ).rowCount;
        assert.equal(await joined(dan.id), 0);
        const history = await f.pool.query(
          "SELECT DISTINCT actor_user_id AS actor FROM lux_finding_activity WHERE from_value=to_jsonb($1::text) AND to_value='null'::jsonb AND reason IS NOT NULL",
          [dan.id],
        );
        assert.deepEqual(history.rows, [{ actor: "lux" }]);
        await removePerson(dan.id);

        // Their address gets a new invitation and a new account.
        const back = await join("dan@example.test");
        assert.notEqual(back.id, dan.id);
        assert.deepEqual(await views(back), [member, member]);

        // The regular job covers removed people too.
        const eve = await join("eve@example.test");
        await f.pool.query(
          "UPDATE lux_local_people SET removed_at=now(),password_hash=NULL WHERE id=$1",
          [eve.id],
        );
        assert.equal((await invite("eve@example.test")).status, 409);
        await alerts(queue, "eve@example.test");
        // Someone who unsubscribed stays on record, so nobody can add them again.
        const unsubscribed = async () =>
          (
            await f.pool.query(
              "SELECT 1 FROM lux_alert_recipients WHERE email='eve@example.test' AND unsubscribed_at IS NOT NULL AND removed_at IS NULL",
            )
          ).rowCount;
        await alerts(second, "eve@example.test");
        await f.pool.query(
          "INSERT INTO lux_finding_team_members(owner,user_id,email,role) VALUES($1,$2,'eve@example.test','member')",
          [second.owner, eve.id],
        );
        await f.pool.query(
          `WITH stopped AS (UPDATE lux_alert_recipients SET unsubscribed_at=now(),confirmed_at=NULL
             WHERE owner=$1 AND email='eve@example.test' RETURNING id)
           DELETE FROM lux_webhooks WHERE id IN (SELECT id FROM stopped)`,
          [second.owner],
        );
        await dispatch(undefined, undefined, false);
        assert.deepEqual(await alerted(queue), []);
        assert.equal(await unsubscribed(), 1);
        await gone(eve.id);
        assert.equal(await joined(eve.id), 0);
        assert.equal(await joined(back.id), 1);
        assert.equal(await joined(admin.id), 1);
        await join("eve@example.test");

        // One queue that fails does not keep the others from being finished.
        const people: string[] = [];
        for (const name of ["gil", "hal", "ida"])
          people.push((await join(`${name}@example.test`)).id);
        const failing = "local:00000000-0000-4000-8000-000000000000";
        await f.pool.query(
          `CREATE FUNCTION refuse_removal() RETURNS trigger LANGUAGE plpgsql AS
           $$ BEGIN RAISE EXCEPTION 'This queue fails.'; END $$`,
        );
        await f.pool.query(
          `CREATE TRIGGER refuse_removal BEFORE DELETE ON lux_finding_team_members
           FOR EACH ROW WHEN (OLD.owner='${failing}') EXECUTE FUNCTION refuse_removal()`,
        );
        for (const id of people)
          await f.pool.query(
            "INSERT INTO lux_finding_team_members(owner,user_id,email,role) VALUES($1,$2,$2,'member')",
            [failing, id],
          );
        const left = async () =>
          (
            await f.pool.query(
              "SELECT owner FROM lux_finding_team_members WHERE user_id=ANY($1)",
              [people],
            )
          ).rows.map((row) => row.owner);
        await assert.rejects(
          removePerson(people[0]!),
          /couldn't finish removing them/,
        );
        assert.equal((await left()).filter((o) => o === queue.owner).length, 2);
        await f.pool.query(
          "UPDATE lux_local_people SET removed_at=now() WHERE id::text=ANY($1)",
          [people],
        );
        await dispatch(undefined, undefined, false);
        assert.deepEqual(await left(), [failing, failing, failing]);
        // Every queue gets a turn, also beside one with many failing members.
        await f.pool.query(
          `WITH people AS (
             INSERT INTO lux_local_people(id,email,sign_in_revision,removed_at)
             SELECT gen_random_uuid(),'many-'||n||'@example.test',gen_random_uuid(),now()
             FROM generate_series(1,1003) n RETURNING id,email)
           INSERT INTO lux_finding_team_members(owner,user_id,email,role)
           SELECT CASE WHEN n<=1000 THEN $1 ELSE 'local:00000000-0000-4000-8000-00000000000'||(n-1000) END,id,email,'member'
           FROM (SELECT *,row_number() OVER () AS n FROM people) p`,
          [failing],
        );
        await dispatch(undefined, undefined, false);
        const many = await f.pool.query(
          "SELECT owner,count(*)::int AS members FROM lux_finding_team_members WHERE email LIKE 'many-%' GROUP BY owner",
        );
        assert.deepEqual(many.rows, [{ owner: failing, members: 1000 }]);
        await f.pool.query(
          "DROP TRIGGER refuse_removal ON lux_finding_team_members",
        );
        await f.pool.query(
          "DELETE FROM lux_finding_team_members WHERE email LIKE 'many-%'",
        );
        await dispatch(undefined, undefined, false);
        assert.deepEqual(await left(), []);

        // A removed person's own queue closes for everyone in it.
        const readAgent = async (token: string, id: string) => {
          const result = await callCustomerTool(
            "lux_get_findings_by_id_queue",
            { id },
            await authenticateCustomer(
              request("local:owner", "", "GET", undefined, token),
            ),
          );
          return !result.isError;
        };
        const addMember = (owner: string, id: string, role = "member") =>
          f.pool.query(
            "INSERT INTO lux_finding_team_members(owner,user_id,email,role) VALUES($1,$2,$2||'@example.test',$3)",
            [owner, id, role],
          );
        const markRemoved = (id: string) =>
          f.pool.query(
            "UPDATE lux_local_people SET removed_at=now() WHERE id=$1",
            [id],
          );
        const shareQueue = async (person: { id: string; cookie: string }) => {
          const own = new PostgresStore(`local:${person.id}`, f.pool);
          const ownFinding = await finding(own);
          await addMember(own.owner, back.id);
          await addMember(own.owner, admin.id, "admin");
          await browse(person.cookie, `/findings/${ownFinding}/queue`, "PUT", {
            assigneeId: back.id,
          });
          const made = await browse(
            person.cookie,
            "/findings/team/invites",
            "POST",
            { email: "late@example.test" },
          );
          assert.equal(made.status, 201);
          await alerts(own, "guest@example.test", "stopped@example.test");
          return { own, id: ownFinding };
        };
        // Members, open invitations, alert addresses, waiting alerts,
        // notifications and assignments left in a queue.
        const remains = async (own: PostgresStore) =>
          (
            await f.pool.query(
              `SELECT ARRAY[
                (SELECT count(*) FROM lux_finding_team_members WHERE owner=$1),
                (SELECT count(*) FROM lux_finding_team_invites WHERE owner=$1 AND accepted_at IS NULL AND cancelled_at IS NULL),
                (SELECT count(*) FROM lux_alert_recipients WHERE owner=$1 AND removed_at IS NULL),
                (SELECT count(*) FROM lux_webhooks WHERE owner=$1 AND kind='recipient'),
                (SELECT count(*) FROM lux_finding_notifications WHERE owner=$1),
                (SELECT count(*) FROM lux_records WHERE owner=$1 AND kind='finding' AND data ? 'assigneeId')
              ]::int[] AS n`,
              [own.owner],
            )
          ).rows[0].n as number[];
        const untouched = [2, 1, 2, 2, 1, 1];
        const closed = [0, 0, 0, 0, 0, 0];
        // What a member can do in a queue: by session, by token and by MCP.
        const access = async (
          person: { cookie: string; token: string },
          own: PostgresStore,
          id: string,
        ) => [
          (
            await browse(
              person.cookie,
              `/findings/team?workspaceOwner=${own.owner}`,
            )
          ).status,
          (await browse(person.cookie, `/findings/${id}/queue`)).status,
          (await withToken(person.token, `/findings/${id}/queue`)).status,
          await readAgent(person.token, id),
        ];
        const open = [200, 200, 200, true];
        const refused = [403, 404, 404, false];

        const ownItem = item.split("/")[2]!;
        await addMember(second.owner, back.id);
        const zoe = await join("zoe@example.test");
        const zoes = await shareQueue(zoe);
        assert.deepEqual(await remains(zoes.own), untouched);
        // The People page counts who shares each queue.
        const counts = new Map(
          (await listPeople()).map((p) => [p.id, p.queueMembers]),
        );
        assert.deepEqual(
          [zoe.id, admin.id, back.id].map((id) => counts.get(id)),
          [2, 1, 0],
        );
        const stopped = "s".repeat(43);
        await f.pool.query(
          `WITH stopped AS (UPDATE lux_alert_recipients SET unsubscribed_at=now(),confirmed_at=NULL,token_hash=$2
             WHERE owner=$1 AND email='stopped@example.test' RETURNING id)
           DELETE FROM lux_webhooks WHERE id IN (SELECT id FROM stopped)`,
          [zoes.own.owner, digest(stopped)],
        );
        await alerts(queue, "fay@example.test");
        for (const person of [back, admin])
          assert.deepEqual(await access(person, zoes.own, zoes.id), open);
        // A change that starts during the removal is refused.
        const late = await atOnce(
          zoes.own,
          async () => {
            await removePerson(zoe.id);
            return { status: 200 };
          },
          () =>
            browse(back.cookie, `/findings/${zoes.id}/queue`, "PUT", {
              note: "Too late",
            }),
        );
        assert.equal(late.status, 404);
        for (const person of [back, admin])
          assert.deepEqual(await access(person, zoes.own, zoes.id), refused);
        assert.deepEqual(await remains(zoes.own), closed);
        await assert.rejects(changeRecipientLink(stopped, "confirm"), {
          status: 404,
        });
        // The finding is still stored, with a record of the change.
        const kept = await zoes.own.get("finding", zoes.id);
        assert.equal(kept.title, "Cart total is wrong");
        assert.equal(kept.note, undefined);
        const changes = await f.pool.query(
          "SELECT actor_user_id AS actor FROM lux_finding_activity WHERE owner=$1 AND from_value=to_jsonb($2::text) AND to_value='null'::jsonb",
          [zoes.own.owner, back.id],
        );
        assert.deepEqual(changes.rows, [{ actor: "lux" }]);
        // Their other queues stay.
        assert.deepEqual(await access(back, queue, ownItem), open);
        assert.equal(await joined(back.id), 2);
        assert.deepEqual(await alerted(queue), ["fay@example.test"]);

        // The regular job closes the queues of people removed earlier, also when
        // one of them fails.
        const uma = await join("uma@example.test");
        const umas = await shareQueue(uma);
        const vic = await join("vic@example.test");
        const vics = await shareQueue(vic);
        const wes = await join("wes@example.test");
        const wess = await shareQueue(wes);
        const company = new PostgresStore(`workspace:${randomUUID()}`, f.pool);
        await alerts(company, "guest@example.test");
        await f.pool.query(
          `CREATE TRIGGER refuse_removal BEFORE DELETE ON lux_finding_team_members
           FOR EACH ROW WHEN (OLD.owner='${umas.own.owner}') EXECUTE FUNCTION refuse_removal()`,
        );
        // The regular job ends company memberships as well.
        const acme = `workspace:${randomUUID()}`;
        await f.pool.query(
          "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Acme','local:owner')",
          [acme],
        );
        await f.pool.query(
          `INSERT INTO lux_workspace_members(id,owner,actor,email,role)
           SELECT gen_random_uuid(),$1,actor,NULL,'operator' FROM unnest($2::text[]) actor`,
          [acme, ["local:owner", `local:${back.id}`, `local:${uma.id}`]],
        );
        const memberships = async () =>
          (
            await f.pool.query(
              "SELECT 1 FROM lux_workspace_members WHERE owner=$1 AND actor=$2 AND revoked_at IS NULL",
              [acme, `local:${uma.id}`],
            )
          ).rowCount;
        assert.equal(await memberships(), 1);
        await assert.rejects(removePerson(uma.id), {
          message:
            "uma@example.test can't sign in any more, but Lux couldn't finish removing them. It will keep trying.",
        });
        // The other steps of the removal are finished.
        assert.equal(await joined(uma.id), 0);
        assert.equal(await memberships(), 0);
        await markRemoved(vic.id);
        // The hosted service has no people of its own.
        delete process.env.LUX_IDENTITY;
        await dispatch(undefined, undefined, false);
        process.env.LUX_IDENTITY = "local";
        assert.deepEqual(await remains(vics.own), untouched);
        await dispatch(undefined, undefined, false);
        assert.deepEqual(await remains(vics.own), closed);
        // Other steps had already cancelled the invitation and stopped the alerts.
        assert.deepEqual(await remains(umas.own), [2, 0, 2, 0, 1, 1]);
        assert.deepEqual(await access(back, vics.own, vics.id), refused);
        await vics.own.get("finding", vics.id);
        await f.pool.query(
          "DROP TRIGGER refuse_removal ON lux_finding_team_members",
        );
        await dispatch(undefined, undefined, false);
        assert.deepEqual(await remains(umas.own), closed);
        await f.pool.query(
          "UPDATE lux_workspace_members SET revoked_at=NULL WHERE owner=$1",
          [acme],
        );
        await dispatch(undefined, undefined, false);
        assert.equal(await memberships(), 0);
        const others = await f.pool.query(
          "SELECT 1 FROM lux_workspace_members WHERE owner=$1 AND revoked_at IS NULL",
          [acme],
        );
        assert.equal(others.rowCount, 2);
        // Everybody else's queue stays open.
        assert.deepEqual(await remains(wess.own), untouched);
        assert.deepEqual(await access(back, queue, ownItem), open);
        assert.deepEqual(await alerted(queue), ["fay@example.test"]);
        assert.deepEqual(await alerted(company), ["guest@example.test"]);
        // An invitation or an alert address that was added late goes too.
        await alerts(vics.own, "guest@example.test");
        await dispatch(undefined, undefined, false);
        assert.deepEqual(await remains(vics.own), closed);
        await f.pool.query(
          "UPDATE lux_finding_team_invites SET cancelled_at=NULL WHERE owner=$1",
          [vics.own.owner],
        );
        assert.deepEqual(await remains(vics.own), [0, 1, 0, 0, 0, 0]);
        await dispatch(undefined, undefined, false);
        assert.deepEqual(await remains(vics.own), closed);
        // Only a removed person's queue can close.
        await closeFindingQueue(wess.own, "lux");
        assert.deepEqual(await remains(wess.own), untouched);
      } finally {
        for (const name of Object.keys(settings)) delete process.env[name];
      }
    });

    await t.test("the hosted service", async () => {
      const person = () => `user_${randomUUID().replaceAll("-", "")}`;
      const [alice, bob] = [person(), person()];
      const queue = new PostgresStore(`clerk:${alice}`, f.pool);
      const item = `/findings/${await finding(queue)}/queue`;
      const made = await f.call(alice, "/findings/team/invites", "POST", {
        email: `${bob}@example.test`,
      });
      const link = new URL(made.data.inviteUrl).searchParams.get("token");
      await f.call(bob, "/findings/team/invites/accept", "POST", {
        token: link,
      });
      assert.equal((await f.call(bob, item)).status, 200);
      const remove = (by: string, id: string) =>
        f.call(
          by,
          `/findings/team/members/${id}?workspaceOwner=${queue.owner}`,
          "DELETE",
        );
      assert.equal((await remove(bob, alice)).status, 403);
      assert.equal((await remove(alice, alice)).status, 409);
      assert.equal((await remove(alice, person())).status, 404);
      assert.deepEqual((await remove(alice, randomUUID())).data, {
        error: "Route not found.",
      });
      await dispatch(undefined, undefined, false);
      assert.equal((await f.call(bob, item)).status, 200);
      // Bob joined with one address and signs in with a newer one. Lux does not
      // use the others on the account, because they may not be verified.
      const joined = `${bob}@example.test`;
      savedAddresses.set(bob, [`new-${joined}`, `other-${joined}`]);
      await alerts(queue, joined, `new-${joined}`, `other-${joined}`);
      const note = (text: string) => f.call(bob, item, "PUT", { note: text });
      assert.equal((await note("Seen")).status, 200);
      // A removal and a change at the same time.
      const change = await atOnce(
        queue,
        () => remove(alice, bob),
        () => note("Later"),
      );
      assert.deepEqual(
        [change.status, change.data.error],
        [404, "Finding not found."],
      );
      assert.deepEqual(await alerted(queue), [`other-${joined}`]);
      const saved = await f.call(alice, item);
      assert.match(JSON.stringify(saved.data), /Seen/);
      assert.doesNotMatch(JSON.stringify(saved.data), /Later/);
      assert.equal((await f.call(bob, item)).status, 404);

      // Lux saves its own changes, and company members save theirs.
      const id = item.split("/")[2]!;
      await updateFindingQueue(queue, id, "lux", { priority: "urgent" });
      assert.equal((await queue.get("finding", id)).priority, "urgent");
      const company = (
        await f.call(alice, "/workspaces", "POST", { name: "Acme" })
      ).data.owner as string;
      const carol = person();
      const invited = await f.call(
        alice,
        "/workspace/invitations",
        "POST",
        { email: `${carol}@example.test`, role: "operator" },
        company,
      );
      const accepted = await f.call(
        carol,
        "/workspace/invitations/accept",
        "POST",
        { token: invited.data.token },
      );
      assert.equal(accepted.status, 200);
      const store = new PostgresStore(company, f.pool);
      const theirs = await finding(store);
      for (const member of [alice, carol]) {
        const change = await f.call(
          member,
          `/findings/${theirs}/queue`,
          "PUT",
          { note: `Seen by ${member}` },
          company,
        );
        assert.equal(change.status, 200);
        assert.equal(
          (await store.get("finding", theirs)).note,
          `Seen by ${member}`,
        );
      }
      await updateFindingQueue(store, theirs, "lux", { priority: "low" });
      assert.equal((await store.get("finding", theirs)).priority, "low");
    });

    await t.test("other changes to a queue", async () => {
      const person = () => `user_${randomUUID().replaceAll("-", "")}`;
      const [alice, bob, carol] = [person(), person(), person()];
      const queue = new PostgresStore(`clerk:${alice}`, f.pool);
      const id = await finding(queue);
      const { projectId, runId } = await queue.get("finding", id);
      await f.pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
        [
          queue.owner,
          runId,
          JSON.stringify({ id: runId, projectId, state: "completed" }),
        ],
      );
      const original = randomUUID();
      await f.pool.query(
        `INSERT INTO lux_records(owner,kind,id,data)
         SELECT owner,kind,$2::uuid,data||jsonb_build_object('id',$2::uuid) FROM lux_records WHERE id=$1`,
        [id, original],
      );
      const linear = await installLinearFixture({
        pool: f.pool,
        owner: queue.owner,
      } as unknown as Parameters<typeof installLinearFixture>[0]);
      await f.pool.query(
        "INSERT INTO lux_linear_project_defaults(owner,project_id,workspace_id,team_id,team_name) VALUES($1,$2,'fixture-workspace',$3,'Engineering')",
        [queue.owner, projectId, linear.team.id],
      );
      const join = (id: string, role: string) =>
        f.pool.query(
          "INSERT INTO lux_finding_team_members(owner,user_id,email,role) VALUES($1,$2,$3,$4)",
          [queue.owner, id, `${id}@example.test`, role],
        );
      await join(carol, "member");
      const shared = `?workspaceOwner=${queue.owner}`;
      const invite = (
        await f.call(alice, "/findings/team/invites", "POST", {
          email: `${person()}@example.test`,
        })
      ).data.id as string;
      const { states } = (await f.call(alice, "/findings/workflow")).data;
      const by = (path: string, method: string, body?: unknown) => () =>
        f.call(bob, path, method, body);
      try {
        for (const [change, refused, allowed] of [
          [by(`/findings/${id}/jira`, "POST", {}), 404, 409],
          [
            by(`/findings/${id}/linear`, "POST", {
              issueId: linear.privateIssue.id,
            }),
            404,
            403,
          ],
          [by(`/findings/${id}/linear`, "POST", {}), 404, 201],
          [
            by(`/findings/${id}/group`, "PUT", {
              duplicateOf: original,
              reason: "The same total",
            }),
            404,
            200,
          ],
          [by(`/findings/workflow${shared}`, "PUT", { states }), 403, 200],
          [by(`/findings/team/invites/${invite}${shared}`, "DELETE"), 403, 200],
          [by(`/findings/team/members/${carol}${shared}`, "DELETE"), 403, 200],
        ] as const) {
          await join(bob, "admin");
          const sent = linear.created.length;
          const late = await atOnce(
            queue,
            () => f.call(alice, `/findings/team/members/${bob}`, "DELETE"),
            change,
          );
          assert.equal(late.status, refused, JSON.stringify(late.data));
          assert.match(
            late.data.error,
            refused === 404
              ? /^Finding not found\.$/
              : /^Workspace owner access is required/,
          );
          assert.equal(linear.created.length, sent);
          // The same change by a current member.
          await join(bob, "admin");
          const now = await change();
          assert.equal(now.status, allowed, JSON.stringify(now.data));
          await f.call(alice, `/findings/team/members/${bob}`, "DELETE");
        }
        assert.equal(linear.created.length, 1);
      } finally {
        linear.restore();
      }
    });
  },
);
