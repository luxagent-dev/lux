// The steps of removing somebody from a self-hosted server. Each later step can
// fail or wait on its own, and the regular job finishes it. Real PostgreSQL.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { createToken } from "../src/customer-access.ts";
import { customerAccount } from "../src/customer-account.ts";
import { customerRequest, sessionRequest } from "../src/customer-requests.ts";
import { dispatch } from "../src/dispatch.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { csrf, failure, hostedAPI } from "../src/hosted-api.ts";
import {
  createAccountFromInvitation,
  endFormerCredentials,
  pendingInvitation,
  readSession,
  removePerson,
  signIn,
  signInWithSso,
} from "../src/local-accounts.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { stopRemovedPersonWork } from "../src/removed-person-work.ts";
import { startQueuedRun } from "../src/run-admission.ts";
import { digest } from "../src/secrets.ts";
import { revokeActorWorkspaces } from "../src/workspaces.ts";

const PASSWORD = "a long enough password";

test(
  "the steps of removing a person",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const f = await enterpriseFixture("removed-person-steps");
    t.after(() => f.close());
    Object.assign(process.env, {
      LUX_IDENTITY: "local",
      LUX_OWNER_EMAIL: "owner@example.test",
      LUX_OWNER_PASSWORD: PASSWORD,
    });
    t.after(() => {
      delete process.env.LUX_IDENTITY;
    });

    const company = async () => {
      const owner = `workspace:${randomUUID()}`;
      await f.pool.query(
        "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Acme','local:owner')",
        [owner],
      );
      return owner;
    };
    const join = (owner: string, actor: string) =>
      f.pool.query(
        "INSERT INTO lux_workspace_members(id,owner,actor,email,role) VALUES($1,$2,$3,NULL,$4)",
        [
          randomUUID(),
          owner,
          actor,
          actor === "local:owner" ? "admin" : "operator",
        ],
      );
    const invite = async (owner: string, email: string) => {
      const token = randomBytes(32).toString("base64url");
      await f.pool.query(
        "INSERT INTO lux_workspace_invitations(id,owner,email,token_hash,created_by,expires_at,role) VALUES($1,$2,$3,$4,'local:owner',now()+interval '7 days','operator')",
        [randomUUID(), owner, email, digest(token)],
      );
      return token;
    };
    const inviteToQueue = (email: string) =>
      f.pool.query(
        "INSERT INTO lux_finding_team_invites(owner,id,email,role,token_hash,created_by,expires_at) VALUES('local:owner',$1,$2,'member',$3,'owner',now()+interval '7 days')",
        [randomUUID(), email, randomUUID()],
      );
    const invitations = async (email: string) =>
      (
        await f.pool.query(
          `SELECT (SELECT count(*) FROM lux_workspace_invitations WHERE email=$1 AND accepted_at IS NULL AND revoked_at IS NULL)::int AS company,
             (SELECT count(*) FROM lux_finding_team_invites WHERE email=$1 AND accepted_at IS NULL AND cancelled_at IS NULL)::int AS queue`,
          [email],
        )
      ).rows[0] as { company: number; queue: number };
    const first = await company();
    await join(first, "local:owner");

    // Somebody with a session, a token, an agent connection, a chat connection
    // and open invitations.
    const person = async (name: string) => {
      // Sign-in attempts are limited, and these cases make many.
      await f.pool.query("DELETE FROM lux_request_rates");
      const email = `${name}@example.test`;
      const { value: cookie } = await createAccountFromInvitation(
        "workspaceInvite",
        await invite(first, email),
        PASSWORD,
      );
      const id = (await readSession(cookie))!.personId;
      const owner = `local:${id}`;
      const { token } = await createToken(new PostgresStore(owner, f.pool), {
        name: "CI",
        scopes: ["read"],
        expiresInDays: 1,
      });
      await f.pool.query(
        "INSERT INTO lux_agent_connections(id,owner,name,client_hash,redirect_uri,resource,scopes,consent_hash,challenge,code_expires_at,expires_at) VALUES($1,$2,'Agent','client','http://localhost','resource','{read}',$3,'challenge',now(),now()+interval '1 day')",
        [randomUUID(), owner, randomUUID()],
      );
      await f.pool.query(
        "INSERT INTO lux_webhooks(id,owner,kind,target_box,oauth_managed,connected_user_id,slack_team_id,slack_channel_id,slack_mentions_enabled) VALUES($1,$2,'slack','unused',true,$3,'T123','C123',true)",
        [randomUUID(), owner, `U${id.slice(0, 8)}`],
      );
      await inviteToQueue(email);
      return { id, owner, email, cookie, token: token as string };
    };
    type Person = Awaited<ReturnType<typeof person>>;
    const access = async ({ email, cookie, token }: Person) => [
      Boolean(await readSession(cookie)),
      await signIn(email, PASSWORD).then(
        () => true,
        () => false,
      ),
      await (async () => {
        const request = new Request(`${process.env.APP_ORIGIN}/api/v1/state`, {
          headers: { authorization: `Bearer ${token}` },
        });
        const customer = await customerAccount(request);
        return customerRequest(request, customer, (buffered, store) =>
          hostedAPI(buffered, customer.owner, customer, store),
        );
      })().then(
        (response) => response.status === 200,
        () => false,
      ),
    ];
    const allowed = [true, true, true];
    const ended = [false, false, false];
    // Tokens, connections, chat connections and invitations that are left.
    const remains = async ({ owner, email }: Person) => {
      const { rows } = await f.pool.query(
        `SELECT ARRAY[(SELECT count(*) FROM lux_customer_tokens WHERE owner=$1 AND revoked_at IS NULL),
           (SELECT count(*) FROM lux_agent_connections WHERE owner=$1 AND revoked_at IS NULL),
           (SELECT count(*) FROM lux_webhooks WHERE owner=$1)]::int[] AS n`,
        [owner],
      );
      const open = await invitations(email);
      return [...(rows[0].n as number[]), open.company, open.queue];
    };
    const all = [1, 1, 1, 1, 1];
    const nothing = [0, 0, 0, 0, 0];
    const run = () => dispatch(undefined, undefined, false);
    const unfinished = {
      name: "Error",
      message: /couldn't finish removing them/,
    };

    await t.test("a later step that fails", async () => {
      await f.pool.query(
        `CREATE FUNCTION refuse_change() RETURNS trigger LANGUAGE plpgsql AS
         $$ BEGIN RAISE EXCEPTION 'This change fails.'; END $$`,
      );
      for (const table of [
        "lux_customer_tokens",
        "lux_agent_connections",
        "lux_webhooks",
        "lux_workspace_invitations",
        "lux_finding_team_invites",
      ]) {
        const bob = await person(`bob-${table.replaceAll("_", "-")}`);
        assert.deepEqual(await access(bob), allowed, table);
        assert.deepEqual(await remains(bob), all, table);
        await f.pool.query(
          `CREATE TRIGGER refuse_change BEFORE UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION refuse_change()`,
        );
        await assert.rejects(removePerson(bob.id), unfinished);
        assert.deepEqual(await access(bob), ended, table);
        await run();
        assert.deepEqual(await access(bob), ended, table);
        assert.notDeepEqual(await remains(bob), nothing, table);
        await f.pool.query(`DROP TRIGGER refuse_change ON ${table}`);
        await run();
        assert.deepEqual(await remains(bob), nothing, table);
      }
    });

    await t.test("one unfinished step at a time", async () => {
      // Leaves one thing for the regular job to find.
      const finish = [
        "UPDATE lux_customer_tokens SET revoked_at=now() WHERE owner=$1 AND $2<>''",
        "UPDATE lux_agent_connections SET revoked_at=now() WHERE owner=$1 AND $2<>''",
        "DELETE FROM lux_webhooks WHERE owner=$1 AND $2<>''",
        "UPDATE lux_workspace_invitations SET revoked_at=now() WHERE email=$2 AND $1<>''",
        "UPDATE lux_finding_team_invites SET cancelled_at=now() WHERE email=$2 AND $1<>''",
      ];
      for (const left of finish.keys()) {
        const one = await person(`one-${left}`);
        for (const [step, sql] of finish.entries())
          if (step !== left) await f.pool.query(sql, [one.owner, one.email]);
        await f.pool.query(
          "UPDATE lux_local_people SET removed_at=now() WHERE id=$1",
          [one.id],
        );
        assert.deepEqual(
          await remains(one),
          all.map((n, step) => (step === left ? n : 0)),
        );
        await endFormerCredentials();
        assert.deepEqual(await remains(one), nothing, finish[left]);
      }
    });

    await t.test("an invitation link", async () => {
      const second = await company();
      await join(second, "local:owner");
      const ended = {
        status: 404,
        message:
          "This invitation has expired or was cancelled. Ask for a new link.",
      };
      for (const name of ["fay", "gus"]) {
        const member = await person(name);
        const old = await invite(second, member.email);
        const queueLink = randomBytes(32).toString("base64url");
        await f.pool.query(
          "UPDATE lux_finding_team_invites SET token_hash=$2 WHERE email=$1",
          [member.email, digest(queueLink)],
        );
        const sso = (path: string) =>
          signInWithSso({
            issuer: "https://sso.example.test",
            subject: member.id,
            email: member.email,
            returnPath: path,
          });
        assert(await pendingInvitation("workspaceInvite", old));
        assert(await pendingInvitation("findingInvite", queueLink));
        // Only the first step of the removal is finished.
        await f.pool.query(
          "UPDATE lux_local_people SET removed_at=now() WHERE id=$1",
          [member.id],
        );
        for (const [link, token] of [
          ["workspaceInvite", old],
          ["findingInvite", queueLink],
        ] as const) {
          await assert.rejects(
            createAccountFromInvitation(link, token, PASSWORD),
            ended,
          );
          await assert.rejects(sso(`/?${link}=${token}`), {
            reason: "no-account",
          });
        }
        // An invitation made after it works, with a password or single sign-on.
        const fresh = await invite(second, member.email);
        const { value } =
          name === "fay"
            ? await createAccountFromInvitation(
                "workspaceInvite",
                fresh,
                PASSWORD,
              )
            : await sso(`/?workspaceInvite=${fresh}`);
        const back = (await readSession(value))!.personId;
        assert.notEqual(back, member.id);
        // The older link stays closed for the new account too.
        const accept = (token: string) =>
          sessionRequest(
            new Request(
              `${process.env.APP_ORIGIN}/api/workspace/invitations/accept`,
              {
                method: "POST",
                headers: {
                  origin: process.env.APP_ORIGIN!,
                  "content-type": "application/json",
                  "x-lux-csrf": csrf(`local:${back}`),
                  "idempotency-key": randomUUID(),
                },
                body: JSON.stringify({ token }),
              },
            ),
            `local:${back}`,
            (buffered, store) =>
              hostedAPI(buffered, `local:${back}`, undefined, store, {
                userId: back,
                email: member.email,
              }),
          )
            .catch(failure)
            .then((response) => response.status);
        assert.equal(await accept(old), 404);
        assert.equal(await accept(fresh), 200);
      }
    });

    await t.test("an invitation that ends while it is used", async () => {
      const ways: [
        string,
        (email: string, token: string) => Promise<unknown>,
        object,
      ][] = [
        [
          "password",
          (_email, token) =>
            createAccountFromInvitation("workspaceInvite", token, PASSWORD),
          { status: 404, message: /^This invitation has expired/ },
        ],
        [
          "single sign-on",
          (email, token) =>
            signInWithSso({
              issuer: "https://sso.example.test",
              subject: email,
              email,
              returnPath: `/?workspaceInvite=${token}`,
            }),
          { reason: "no-account" },
        ],
      ];
      const changes = {
        removed:
          "INSERT INTO lux_local_people(id,email,sign_in_revision,removed_at) VALUES(gen_random_uuid(),$1,gen_random_uuid(),now())",
        cancelled:
          "UPDATE lux_workspace_invitations SET revoked_at=now() WHERE email=$1",
      };
      await f.pool.query("DELETE FROM lux_request_rates");
      for (const [way, use, refused] of ways)
        for (const [reason, change] of Object.entries(changes)) {
          const name = `${way}, ${reason}`;
          const email = `${randomUUID()}@example.test`;
          const token = await invite(first, email);
          const pool = database();
          const query = pool.query.bind(pool) as (
            ...input: unknown[]
          ) => Promise<unknown>;
          // The change comes just before the account is saved.
          const mocked = t.mock.method(
            pool,
            "query",
            async (...input: unknown[]) => {
              if (
                String(input[0]).includes(
                  way === "password"
                    ? "lux_local_people WHERE email=$1"
                    : "INSERT INTO lux_local_people",
                )
              ) {
                mocked.mock.restore();
                await f.pool.query(change, [email]);
              }
              return query(...input);
            },
          );
          await assert.rejects(use(email, token), refused, name);
          const { rows } = await f.pool.query(
            `SELECT (SELECT count(*) FROM lux_local_people WHERE email=$1 AND removed_at IS NULL)::int AS accounts,
               (SELECT count(*) FROM lux_local_people WHERE email=$1)::int
                 +(SELECT count(*) FROM lux_workspace_invitations WHERE email=$1 AND revoked_at IS NOT NULL)::int AS changes`,
            [email],
          );
          assert.deepEqual(rows, [{ accounts: 0, changes: 1 }], name);
        }
    });

    await t.test("a start that waits", async () => {
      const hal = await person("hal");
      await join(first, hal.owner);
      const { rows } = await f.pool.query(
        "SELECT id FROM lux_customer_tokens WHERE owner=$1",
        [hal.owner],
      );
      const waiting: [PostgresStore, string][] = [];
      for (const owner of [hal.owner, first]) {
        const store = new PostgresStore(owner, f.pool);
        const project = await store.insert(
          "project",
          projectSchema.parse({ origin: "https://shop.example.test" }),
        );
        for (const [source, authority] of [
          ["api", { accessId: rows[0].id, accessKind: "token" }],
          ["slack", { chatConnectionId: randomUUID() }],
        ] as const) {
          const agent = await store.insert(
            "agent",
            agentSchema.parse({ projectId: project.id, mode: "vanilla" }),
          );
          await store.query(
            `INSERT INTO lux_run_admissions(id,owner,agent_id,request,authority,agent_revision,reason)
             VALUES($1,$2,$3,$4,$5,'legacy','{"kind":"retry"}')`,
            [
              randomUUID(),
              owner,
              agent.id,
              { source },
              { actor: hal.owner, delegatedScopes: ["run"], ...authority },
            ],
          );
          waiting.push([store, agent.id]);
        }
      }
      const answer = async ([store, id]: [PostgresStore, string]) => {
        await store
          .transaction(async () => {
            await startQueuedRun(store, id);
            answers.push((await store.get("agent", id)).queuedStartError);
            // Keeps the request for the next question.
            throw new Error("Undo");
          })
          .catch(() => {});
        return answers.pop();
      };
      const answers: (string | undefined)[] = [];
      const disabled =
        "This run did not start: The person who asked for it no longer has access.";
      for (const start of waiting)
        assert.notEqual(await answer(start), disabled);
      await f.pool.query(
        "UPDATE lux_local_people SET removed_at=now() WHERE id=$1",
        [hal.id],
      );
      for (const start of waiting) assert.equal(await answer(start), disabled);
    });

    await t.test("a token that is locked", async () => {
      const cat = await person("cat");
      const lock = await f.pool.connect();
      try {
        await lock.query("BEGIN");
        await lock.query(
          "SELECT 1 FROM lux_customer_tokens WHERE owner=$1 FOR UPDATE",
          [cat.owner],
        );
        const removal = assert.rejects(removePerson(cat.id), unfinished);
        let waiting: number | undefined;
        for (let tries = 0; !waiting && tries < 200; tries++) {
          const { rows } = await f.pool.query(
            "SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE 'UPDATE lux_customer_tokens%'",
          );
          waiting = rows[0]?.pid;
          if (!waiting) await new Promise((resolve) => setTimeout(resolve, 20));
        }
        assert(waiting, "The removal did not wait.");
        // The clean-up still waits, and the access has ended.
        assert.equal(await readSession(cat.cookie), undefined);
        await assert.rejects(signIn(cat.email, PASSWORD));
        // The same as when the time for one database step is over.
        await f.pool.query("SELECT pg_cancel_backend($1)", [waiting]);
        await removal;
      } finally {
        await lock.query("ROLLBACK");
        lock.release();
      }
      assert.deepEqual(await access(cat), ended);
      await run();
      assert.deepEqual(await remains(cat), nothing);
    });

    await t.test("an alert destination that is locked", async () => {
      const ida = await person("ida");
      await f.pool.query(
        "UPDATE lux_local_people SET removed_at=now() WHERE id=$1",
        [ida.id],
      );
      const store = new PostgresStore(ida.owner);
      const lock = await f.pool.connect();
      try {
        await lock.query("BEGIN");
        await lock.query(
          "SELECT 1 FROM lux_webhooks WHERE owner=$1 FOR UPDATE",
          [ida.owner],
        );
        await assert.rejects(stopRemovedPersonWork(store), {
          message: "canceling statement due to lock timeout",
        });
        // The shorter wait ends with this step.
        assert.deepEqual((await store.query("SHOW lock_timeout")).rows, [
          { lock_timeout: "0" },
        ]);
      } finally {
        await lock.query("ROLLBACK");
        lock.release();
      }
      await stopRemovedPersonWork(store);
      await run();
    });

    await t.test("a new invitation while the job still has work", async () => {
      const dan = await person("dan");
      await join(first, dan.owner);
      await f.pool.query(
        "UPDATE lux_local_people SET removed_at=now() WHERE id=$1",
        [dan.id],
      );
      const token = await invite(first, dan.email);
      await inviteToQueue("dan-again@example.test");
      await f.pool.query(
        "UPDATE lux_finding_team_invites SET cancelled_at=now() WHERE email=$1",
        [dan.email],
      );
      await inviteToQueue(dan.email);
      await run();
      assert.deepEqual(await remains(dan), [0, 0, 0, 1, 1]);
      const { value } = await createAccountFromInvitation(
        "workspaceInvite",
        token,
        "another long password",
      );
      assert.notEqual((await readSession(value))!.personId, dan.id);
    });

    await t.test("a company that fails, and somebody put back", async () => {
      const companies = [await company(), await company(), await company()];
      const [failing] = companies.toSorted();
      const memberOf = async (actor: string) =>
        (
          await f.pool.query(
            "SELECT owner FROM lux_workspace_members WHERE actor=$1 AND revoked_at IS NULL",
            [actor],
          )
        ).rows.map((row) => row.owner as string);
      await f.pool.query(
        `CREATE TRIGGER refuse_change BEFORE UPDATE ON lux_workspace_members
         FOR EACH ROW WHEN (OLD.owner='${failing}') EXECUTE FUNCTION refuse_change()`,
      );
      const eve = await person("eve");
      const hosted = `clerk:user_${randomUUID().replaceAll("-", "")}`;
      for (const actor of [eve.owner, hosted])
        for (const owner of companies) await join(owner, actor);
      await assert.rejects(removePerson(eve.id), unfinished);
      assert.deepEqual(await memberOf(eve.owner), [failing]);
      // The hosted service uses the same step when an account is deleted.
      process.env.LUX_IDENTITY = "clerk";
      await assert.rejects(revokeActorWorkspaces(hosted), /This change fails/);
      assert.deepEqual(await memberOf(hosted), [failing]);
      process.env.LUX_IDENTITY = "local";
      await f.pool.query("DROP TRIGGER refuse_change ON lux_workspace_members");

      // Put back while the job waits for the company.
      const lock = await f.pool.connect();
      try {
        await lock.query("BEGIN");
        await lock.query(
          "SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
          [failing],
        );
        const job = run();
        for (let tries = 0; ; tries++) {
          const { rows } = await f.pool.query(
            "SELECT count(*)::int AS n FROM pg_locks l JOIN pg_database d ON d.oid=l.database WHERE l.locktype='advisory' AND NOT l.granted AND d.datname=current_database()",
          );
          if (rows[0].n) break;
          assert(tries < 200, "The job did not wait.");
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        await f.pool.query(
          "UPDATE lux_local_people SET removed_at=NULL WHERE id=$1",
          [eve.id],
        );
        await lock.query("COMMIT");
        await job;
      } finally {
        lock.release(true);
      }
      assert.deepEqual(await memberOf(eve.owner), [failing]);
      await removePerson(eve.id);
      assert.deepEqual(await memberOf(eve.owner), []);
    });
  },
);
