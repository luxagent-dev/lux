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
  localOwner,
  pendingReset,
  readSession,
  resetPassword,
  sendActivationCode,
  signIn,
  signInWithSso,
} from "../src/local-accounts.ts";
import { database } from "../src/postgres.ts";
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
      const migrations = new URL("../migrations/", import.meta.url);
      for (const file of (await readdir(migrations)).toSorted())
        if (/^\d+_.*\.sql$/.test(file) && Number(file.slice(0, 3)) < 93)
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
        assert.deepEqual((await migrate(pool)).applied, [93]);
        assert.equal(await personIn(memberSession), member);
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
      const invite = async (address: string, invitedBy: string) => {
        const value = token();
        await pool.query(
          `INSERT INTO lux_workspace_invitations(id,owner,email,token_hash,created_by,expires_at,role)
           VALUES($1,$2,$3,$4,$5,now()+interval '1 day','viewer')`,
          [randomUUID(), company, address, digest(value), invitedBy],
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

      for (const step of ["code", "invitation"])
        await t.test(`a password account waits for its ${step}`, async () => {
          email(true);
          const address = `waiting-${step}@example.test`;
          const invitation = await invite(address, localOwner(member));
          await sendActivationCode("workspaceInvite", invitation);
          const code = messages.pop()!.text.match(/\b[0-9a-f]{48}\b/)![0];
          const lock = await pool.connect();
          try {
            await lock.query("BEGIN");
            await lock.query(
              "SELECT pg_advisory_xact_lock(hashtextextended('__local_accounts__',0))",
            );
            const result = Promise.allSettled([join(invitation, code)]);
            for (let tries = 0; ; tries++) {
              const waiting = await lock.query(
                "SELECT 1 FROM pg_stat_activity WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid))",
              );
              if (waiting.rowCount) break;
              assert(tries < 200, "The account did not wait.");
              await new Promise((resolve) => setTimeout(resolve, 20));
            }
            await lock.query(
              step === "code"
                ? "UPDATE lux_local_activations SET expires_at=statement_timestamp() WHERE email=$1"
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
          if (step === "invitation") {
            // The same code works when the invitation is extended.
            await pool.query(
              "UPDATE lux_workspace_invitations SET expires_at=now()+interval '1 day' WHERE email=$1",
              [address],
            );
            await join(invitation, code);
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
