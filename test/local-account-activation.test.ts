import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { csrf, hostedAPI } from "../src/hosted-api.ts";
import {
  createAccountFromInvitation,
  type InvitationLink,
  createPasswordReset,
  localAccount,
  localDirectory,
  localOwner,
  pendingReset,
  readSession,
  resetPassword,
  sendActivationCode,
  signIn,
  signInWithSso,
} from "../src/local-accounts.ts";
import { database } from "../src/postgres.ts";
import { SCHEMA_VERSION } from "../src/schema.ts";
import {
  DAY_MS,
  enforceRate,
  removeOldRequestCounts,
} from "../src/request-rates.ts";
import { digest } from "../src/secrets.ts";

// Checks how invited people make an account, with and without email, and that
// existing members keep access.
test(
  "new accounts confirm their address and existing members keep access",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_[a-z0-9_]+$/);
    const admin = new Pool({ connectionString: url.href });
    const schema = "local_activation_" + randomUUID().replaceAll("-", "");
    await admin.query(`CREATE SCHEMA ${schema}`);
    url.searchParams.set("options", `-c search_path=${schema}`);
    const messages: { to: string[]; text: string }[] = [];
    let mailStatus = 200;
    const mail = createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += chunk;
      messages.push(JSON.parse(body));
      response.writeHead(mailStatus).end();
    });
    await new Promise<void>((resolve) => mail.listen(0, "127.0.0.1", resolve));
    Object.assign(process.env, {
      DATABASE_URL: url.href,
      LUX_IDENTITY: "local",
      LUX_RUNTIME: "local",
      LUX_OWNER_EMAIL: "owner@example.test",
      LUX_OWNER_PASSWORD: randomBytes(24).toString("hex"),
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      LUX_CSRF_SECRET: randomBytes(32).toString("hex"),
      APP_ORIGIN: "http://localhost:3100",
      EMAIL_API_URL: `http://127.0.0.1:${(mail.address() as AddressInfo).port}`,
    });
    const email = (on: boolean) => {
      if (on)
        Object.assign(process.env, {
          LUX_EMAIL_FROM: "Lux <lux@example.test>",
          RESEND_API_KEY: "fixture",
        });
      else {
        delete process.env.LUX_EMAIL_FROM;
        delete process.env.RESEND_API_KEY;
      }
    };
    email(false);
    const pool = database();
    const token = () => randomBytes(32).toString("base64url");
    const password = token();
    const personIn = async (session: { value: string }) =>
      (await readSession(session.value))?.personId;
    const sso = (address: string) =>
      signInWithSso({
        issuer: "https://idp.example.test",
        subject: address,
        email: address,
        returnPath: "/",
      });
    try {
      const activation = 93;
      const migrations = new URL("../migrations/", import.meta.url);
      for (const file of (await readdir(migrations)).toSorted())
        if (/^\d+_.*\.sql$/.test(file) && Number(file.slice(0, 3)) < activation)
          await pool.query(await readFile(new URL(file, migrations), "utf8"));
      const addPerson = async (address: string, subject?: string) => {
        const id = randomUUID();
        await pool.query(
          "INSERT INTO lux_local_people(id,email,sign_in_revision,sso_issuer,sso_subject) VALUES($1,$2,$3,$4,$5)",
          [
            id,
            address,
            randomUUID(),
            subject ? "https://idp.example.test" : null,
            subject ?? null,
          ],
        );
        return id;
      };
      const chooseWithLink = async (id: string) =>
        resetPassword(
          new URL(await createPasswordReset(id)).searchParams.get("token")!,
          password,
        );
      const member = await addPerson("member@example.test");
      const ssoOnly = await addPerson("sso@example.test", "sso@example.test");
      const memberSession = await chooseWithLink(member);
      const resetToken = new URL(
        await createPasswordReset(member),
      ).searchParams.get("token")!;
      const apiToken = randomUUID();
      await pool.query(
        `INSERT INTO lux_customer_tokens(id,owner,name,token_hash,scopes,expires_at)
         VALUES($1,$2,'existing',$3,'{}',now()+interval '1 day')`,
        [apiToken, localOwner(member), digest(token())],
      );

      await t.test("existing members keep their access", async () => {
        assert.deepEqual(
          (await migrate(pool)).applied,
          Array.from(
            { length: SCHEMA_VERSION - activation + 1 },
            (_, index) => activation + index,
          ),
        );
        assert.equal(await personIn(memberSession), member);
        const saved = (await readSession(memberSession.value))!;
        await localDirectory.requireActiveSession(
          localOwner(member),
          saved.sessionId,
        );
        await assert.rejects(
          localDirectory.requireActiveSession(
            localOwner(member),
            saved.sessionId.split(".").slice(0, 2).join("."),
          ),
          /session.*expired or been revoked/i,
        );
        const expires = Number(memberSession.value.split(".")[0]) * 1000;
        const originalNow = Date.now;
        Date.now = () => expires;
        try {
          await assert.rejects(
            localDirectory.requireActiveSession(
              localOwner(member),
              saved.sessionId,
            ),
            /session.*expired or been revoked/i,
          );
        } finally {
          Date.now = originalNow;
        }
        assert.equal(
          await personIn(await signIn("member@example.test", password)),
          member,
        );
        assert.deepEqual(await pendingReset(resetToken), {
          email: "member@example.test",
        });
        assert.equal(
          (await localAccount(localOwner(member))).verifiedEmail,
          "member@example.test",
        );
        const { rows } = await pool.query(
          "SELECT revoked_at FROM lux_customer_tokens WHERE id=$1",
          [apiToken],
        );
        assert.equal(rows[0].revoked_at, null);
        // The owner can still restore access without email.
        assert.equal(await personIn(await chooseWithLink(member)), member);
        await assert.rejects(
          localDirectory.requireActiveSession(
            localOwner(member),
            saved.sessionId,
          ),
          /session.*expired or been revoked/i,
        );
        // Linking single sign-on leaves the password in place.
        assert.equal(await personIn(await sso("member@example.test")), member);
        await signIn("member@example.test", password);
        const marks = await pool.query(
          "SELECT id,email_verified FROM lux_local_people ORDER BY email",
        );
        assert.deepEqual(marks.rows, [
          { id: member, email_verified: false },
          { id: ssoOnly, email_verified: true },
        ]);
      });

      const company = `workspace:${randomUUID()}`;
      await pool.query(
        "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Company',$2)",
        [company, localOwner(member)],
      );
      await pool.query(
        "INSERT INTO lux_workspace_members(id,owner,actor,email,role) VALUES($1,$2,$3,'owner@example.test','admin'),($4,$2,$5,'member@example.test','admin')",
        [
          randomUUID(),
          company,
          localOwner("owner"),
          randomUUID(),
          localOwner(member),
        ],
      );
      const invite = async (
        address: string,
        invitedBy: string,
        workspace = company,
      ) => {
        const value = token();
        if (!invitedBy.startsWith("service:"))
          await pool.query(
            "INSERT INTO lux_workspace_members(id,owner,actor,role) VALUES($1,$2,$3,'admin') ON CONFLICT DO NOTHING",
            [randomUUID(), workspace, invitedBy],
          );
        await pool.query(
          `INSERT INTO lux_workspace_invitations(id,owner,email,token_hash,created_by,expires_at,role)
           VALUES($1,$2,$3,$4,$5,now()+interval '1 day','viewer')`,
          [randomUUID(), workspace, address, digest(value), invitedBy],
        );
        return value;
      };
      const join = (
        invitation: string,
        code?: string,
        link: InvitationLink = "workspaceInvite",
      ) => createAccountFromInvitation(link, invitation, password, code);
      const api = async (
        inviter: string,
        path: string,
        body?: object,
        workspace?: string,
      ) => {
        const response = await hostedAPI(
          new Request(`${process.env.APP_ORIGIN}/api${path}`, {
            method: body ? "POST" : "GET",
            headers: {
              "content-type": "application/json",
              origin: process.env.APP_ORIGIN!,
              "x-lux-csrf": csrf(workspace ?? inviter),
              ...(workspace ? { "x-lux-workspace": workspace } : {}),
            },
            ...(body ? { body: JSON.stringify(body) } : {}),
          }),
          inviter,
        );
        const result = await response.json();
        assert(response.ok, JSON.stringify(result));
        return result;
      };

      await t.test("without email, only the owner's invitation", async () => {
        const fromMember = await invite(
          "first@example.test",
          localOwner(member),
        );
        await assert.rejects(
          join(fromMember),
          /Only the server owner can invite/,
        );
        const fromOwner = await invite(
          "first@example.test",
          localOwner("owner"),
        );
        const id = await personIn(await join(fromOwner));
        assert.equal(
          (await localAccount(localOwner(id!))).verifiedEmail,
          "first@example.test",
        );
      });

      await t.test("the owner's invitations made through the app", async () => {
        for (const [name, inviter, refused] of [
          ["owner", localOwner("owner"), false],
          ["member", localOwner(member), true],
        ] as const) {
          const details = await api(inviter, "/workspace", undefined, company);
          assert.equal(details.inviteesNeedAccount, refused);
          const { inviteUrl } = await api(
            inviter,
            "/workspace/invitations",
            { email: `${name}-company@example.test`, role: "viewer" },
            company,
          );
          const queue = await api(inviter, "/findings/team/invites", {
            email: `${name}-queue@example.test`,
          });
          assert.equal(queue.needsAccount, refused);
          for (const [link, value] of [
            [
              "workspaceInvite",
              new URL(inviteUrl).searchParams.get("workspaceInvite"),
            ],
            [
              "findingInvite",
              new URL(queue.inviteUrl).searchParams.get("token"),
            ],
          ] as const) {
            const joining = join(value!, undefined, link);
            if (refused)
              await assert.rejects(joining, /Only the server owner can invite/);
            else assert(await personIn(await joining));
          }
        }
      });

      await t.test(
        "made-up links don't use up the server's codes",
        async () => {
          email(true);
          const tried = await Promise.allSettled(
            Array.from({ length: 65 }, () =>
              sendActivationCode("workspaceInvite", token()),
            ),
          );
          const reasons = tried.map((result) =>
            String((result as PromiseRejectedResult).reason),
          );
          // The limit is per minute, and the attempts can span two of them.
          const ended = reasons.filter((reason) =>
            /expired or was cancelled/.test(reason),
          ).length;
          assert(ended >= 30 && ended <= 60, `${ended} attempts were checked`);
          await sendActivationCode(
            "workspaceInvite",
            await invite("third@example.test", localOwner(member)),
          );
          assert.deepEqual(messages.pop()?.to, ["third@example.test"]);
          await pool.query("DELETE FROM lux_local_activations");
        },
      );

      await t.test("the limits for codes", async (t) => {
        email(true);
        // Every request falls in the same minute.
        t.mock.timers.enable({
          apis: ["Date"],
          now: new Date("2027-01-05T12:00:00Z"),
        });
        await pool.query("DELETE FROM lux_request_rates");
        const counted = async (key: string) =>
          (
            await pool.query(
              "SELECT count FROM lux_request_rates WHERE owner=$1",
              [`local-activation-email${key}`],
            )
          ).rows[0]?.count ?? 0;
        const another = `workspace:${randomUUID()}`;
        const third = `workspace:${randomUUID()}`;
        for (const owner of [another, third])
          await pool.query(
            "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Another',$2)",
            [owner, localOwner("owner")],
          );
        let people = 0;
        const send = async (
          workspace: string,
          invitedBy: string,
          address = `limit-${++people}@example.test`,
        ) =>
          sendActivationCode(
            "workspaceInvite",
            await invite(address, invitedBy, workspace),
          );
        const refused = /Too many requests/;

        // The limit for one address.
        for (let sent = 0; sent < 2; sent++)
          await send(company, localOwner(member), "same@example.test");
        await assert.rejects(
          send(company, localOwner(member), "same@example.test"),
          refused,
        );
        assert.equal(await counted(`:by:${member}`), 2);
        // The limit for one inviter, over all companies.
        for (let sent = 0; sent < 18; sent++)
          await send(company, localOwner(member));
        await assert.rejects(send(another, localOwner(member)), refused);
        // A service account counts for the person who made it.
        const service = async (madeBy: string) => {
          const id = randomUUID();
          await pool.query(
            "INSERT INTO lux_workspace_service_accounts(id,owner,name,role,created_by) VALUES($1,$2,'Robot','admin',$3)",
            [id, another, madeBy],
          );
          return `service:${id}`;
        };
        const robot = await service(localOwner(member));
        await assert.rejects(send(another, robot), refused);
        await assert.rejects(send(another, await service(robot)), refused);
        assert.equal(await counted(`:for:${another}`), 0);
        assert.equal(await counted(""), 20);
        // The limit for one company.
        for (let sent = 0; sent < 20; sent++)
          await send(another, localOwner(randomUUID()));
        await assert.rejects(send(another, localOwner(randomUUID())), refused);
        assert.equal(await counted(""), 40);
        for (let sent = 0; sent < 20; sent++)
          await send(third, localOwner(randomUUID()));
        const fourth = `workspace:${randomUUID()}`;
        await pool.query(
          "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Fourth',$2)",
          [fourth, localOwner("owner")],
        );
        await assert.rejects(send(fourth, localOwner(randomUUID())), refused);
        // A refused code doesn't count for the day.
        assert.equal(await counted(":day"), 60);
        assert.equal(await counted(`:for:${fourth}:day`), 0);
        // The server owner's own invitations have only their address's limit.
        for (const workspace of [another, fourth])
          await send(workspace, localOwner("owner"));
        assert.equal(await counted(""), 60);

        // The next minute starts again, but not the day.
        const spend = (key: string, count: number) =>
          pool.query("UPDATE lux_request_rates SET count=$2 WHERE owner=$1", [
            `local-activation-email${key}:day`,
            count,
          ]);
        const noMore = /No more codes can be sent for now/;
        t.mock.timers.tick(60000);
        assert.equal(await counted(":day"), 60);
        assert.equal(await counted(`:by:${member}:day`), 20);
        await spend(`:for:${third}`, 500);
        await assert.rejects(send(third, localOwner(randomUUID())), noMore);
        await send(company, localOwner(member));
        await spend("", 2000);
        await assert.rejects(send(company, localOwner(member)), noMore);
        // The day is checked before the minute that everyone shares.
        const minute = await counted("");
        await assert.rejects(send(company, localOwner(member)), noMore);
        assert.equal(await counted(""), minute);
        // One address gets ten codes a day, also from the server owner.
        const patient = "patient@example.test";
        for (let sent = 0; sent < 10; sent++) {
          if (sent % 2 === 0) t.mock.timers.tick(60000);
          await send(company, localOwner("owner"), patient);
        }
        t.mock.timers.tick(60000);
        // It uses none of its inviter's codes after that.
        const inviter = localOwner(randomUUID());
        await assert.rejects(send(company, inviter, patient), /in 12 hours\.$/);
        assert.equal(
          await counted(`:by:${inviter.slice(inviter.lastIndexOf(":") + 1)}`),
          0,
        );
        // The day still counts two hours later, after old counts are removed.
        t.mock.timers.tick(2 * 3600000);
        await removeOldRequestCounts(pool);
        await assert.rejects(send(company, inviter, patient), /in 10 hours\.$/);
        t.mock.timers.setTime(Date.parse("2027-01-05T23:30:00Z"));
        await assert.rejects(
          send(company, localOwner("owner"), patient),
          /in 1 hour\.$/,
        );
        await send(company, localOwner("owner"));
        t.mock.timers.tick(86400000);
        await send(company, localOwner(member));
        await send(company, localOwner("owner"), patient);

        // A code that could not be sent counts only for this minute of its inviter.
        await pool.query("DELETE FROM lux_request_rates");
        mailStatus = 401;
        await assert.rejects(
          send(company, localOwner(member)),
          /couldn't email the code/,
        );
        for (const key of ["", ":day", `:by:${member}:day`])
          assert.equal(await counted(key), 0);
        assert.equal(await counted(`:by:${member}`), 1);
        // Many addresses that the provider refuses make few requests to it.
        await pool.query("DELETE FROM lux_request_rates");
        messages.length = 0;
        const invitations: string[] = [];
        for (let n = 0; n < 150; n++)
          invitations.push(
            await invite(`refused-${n}@example.test`, localOwner(member)),
          );
        for (let round = 0; round < 3; round++)
          for (let n = 0; n < 150; n += 10)
            await Promise.allSettled(
              invitations
                .slice(n, n + 10)
                .map((link) => sendActivationCode("workspaceInvite", link)),
            );
        assert.equal(messages.length, 20);
        assert.equal(await counted(":day"), 0);
        mailStatus = 200;
        t.mock.timers.reset();
        // A server whose clock is behind still finds the count of its day.
        const budget = {
          key: "clocks",
          bucket: "write",
          limit: 1,
          windowMs: DAY_MS,
          storage: "refuse",
        } as const;
        const late = new Date("2027-01-05T23:59:50Z");
        await enforceRate(pool, budget, late);
        await enforceRate(pool, budget, new Date("2027-01-06T00:00:10Z"));
        await assert.rejects(enforceRate(pool, budget, late), refused);
        await pool.query("DELETE FROM lux_request_rates");
        await pool.query("DELETE FROM lux_local_activations");
        messages.length = 0;
      });

      const verified = async (address: string) => {
        const result = await pool.query(
          "SELECT email_verified FROM lux_local_people WHERE email=$1",
          [address],
        );
        return result.rows;
      };

      await t.test("an invited person joins with single sign-on", async () => {
        email(false);
        const address = "identity@example.test";
        const invitation = await invite(address, localOwner(member));
        await signInWithSso({
          issuer: "https://idp.example.test",
          subject: address,
          email: address,
          returnPath: "/?workspaceInvite=" + invitation,
        });
        assert.deepEqual(await verified(address), [{ email_verified: true }]);
      });

      for (const step of ["code", "invitation", "queue"])
        await t.test(`a password account waits for its ${step}`, async () => {
          email(true);
          const address = `waiting-${step}@example.test`;
          const link = step === "queue" ? "findingInvite" : "workspaceInvite";
          const invitation =
            step === "queue"
              ? token()
              : await invite(address, localOwner(member));
          if (step === "queue")
            await pool.query(
              `INSERT INTO lux_finding_team_invites(owner,id,email,role,token_hash,created_by,expires_at)
               VALUES($1,$2,$3,'member',$4,$5,now()+interval '1 day')`,
              [
                localOwner(member),
                randomUUID(),
                address,
                digest(invitation),
                member,
              ],
            );
          await sendActivationCode(link, invitation);
          const code = messages.pop()!.text.match(/\b[0-9a-f]{48}\b/)![0];
          const lock = await pool.connect();
          try {
            await lock.query("BEGIN");
            await lock.query(
              "SELECT pg_advisory_xact_lock(hashtextextended('__local_accounts__',0))",
            );
            const result = Promise.allSettled([join(invitation, code, link)]);
            for (let tries = 0; ; tries++) {
              const waiting = await lock.query(
                "SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))",
              );
              if (waiting.rowCount) break;
              assert(tries < 200, `The account did not wait for ${step}.`);
              await new Promise((resolve) => setTimeout(resolve, 20));
            }
            await lock.query(
              step === "code"
                ? "UPDATE lux_local_activations SET expires_at=statement_timestamp() WHERE email=$1"
                : step === "queue"
                  ? "UPDATE lux_finding_team_invites SET expires_at=statement_timestamp() WHERE email=$1"
                  : "UPDATE lux_workspace_invitations SET expires_at=statement_timestamp() WHERE email=$1",
              [address],
            );
            await lock.query("COMMIT");
            const [attempt] = await result;
            assert.equal(attempt.status, "rejected");
            assert.equal(attempt.reason.status, step === "code" ? 400 : 404);
          } finally {
            lock.release(true);
          }
          assert.deepEqual(await verified(address), []);
          if (step !== "code") {
            // The same code works when the invitation is extended.
            await pool.query(
              step === "queue"
                ? "UPDATE lux_finding_team_invites SET expires_at=now()+interval '1 day' WHERE email=$1"
                : "UPDATE lux_workspace_invitations SET expires_at=now()+interval '1 day' WHERE email=$1",
              [address],
            );
            await join(invitation, code, link);
            assert.deepEqual(await verified(address), [
              { email_verified: true },
            ]);
          }
          await pool.query("DELETE FROM lux_local_activations WHERE email=$1", [
            address,
          ]);
        });

      await t.test("with email, a code sent to the address", async () => {
        email(true);
        const address = "second@example.test";
        const [first, second] = [
          await invite(address, localOwner("owner")),
          await invite(address, localOwner(member)),
        ];
        const codeFor = async (invitation: string) => {
          await sendActivationCode("workspaceInvite", invitation);
          const message = messages.pop()!;
          assert.deepEqual(message.to, [address]);
          return message.text.match(/\b[0-9a-f]{48}\b/)![0];
        };
        await assert.rejects(join(first), /code doesn't work/);
        mailStatus = 401;
        await assert.rejects(
          sendActivationCode(
            "workspaceInvite",
            await invite("unsent@example.test", localOwner(member)),
          ),
          (error: Error) =>
            /couldn't email the code/.test(error.message) &&
            !/\d/.test(error.message),
        );
        mailStatus = 200;
        const code = await codeFor(first);
        await assert.rejects(join(second, code), /code doesn't work/);
        await pool.query("UPDATE lux_local_activations SET expires_at=now()");
        await assert.rejects(join(first, code), /code doesn't work/);
        const fresh = await codeFor(second);
        assert(await personIn(await join(second, ` ${fresh.toUpperCase()} `)));
        await assert.rejects(
          join(second, fresh),
          /This email has an account\. Sign in, then reopen the invitation\./,
        );
        const left = await pool.query("SELECT 1 FROM lux_local_activations");
        assert.equal(left.rowCount, 0);
      });
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
      mail.closeAllConnections();
      mail.close();
    }
  },
);
