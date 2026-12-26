import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import {
  changePassword,
  createAccountFromInvitation,
  createPasswordReset,
  localOwner,
  resetPassword,
  signIn,
  signInWithSso,
} from "../src/local-accounts.ts";
import { dispatch } from "../src/dispatch.ts";
import { database } from "../src/postgres.ts";
import { enforceRate, removeOldRequestCounts } from "../src/request-rates.ts";
import { digest } from "../src/secrets.ts";

// Checks the limit of each way to get into an account.
test(
  "each way to get into an account has its own limits",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_[a-z0-9_]+$/);
    const admin = new Pool({ connectionString: url.href });
    const schema = "account_limits_" + randomUUID().replaceAll("-", "");
    await admin.query(`CREATE SCHEMA ${schema}`);
    url.searchParams.set("options", `-c search_path=${schema}`);
    Object.assign(process.env, {
      DATABASE_URL: url.href,
      LUX_IDENTITY: "local",
      LUX_OWNER_EMAIL: "owner@example.test",
      LUX_OWNER_PASSWORD: randomBytes(24).toString("hex"),
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      APP_ORIGIN: "http://localhost:3100",
    });
    delete process.env.RESEND_API_KEY;
    const pool = database();
    const token = () => randomBytes(32).toString("base64url");
    const password = token();
    // The limits are per minute, and a burst can span two of them.
    const attempts = async (work: () => Promise<unknown>, count = 65) => {
      await pool.query("DELETE FROM lux_request_rates");
      const results = await Promise.allSettled(
        Array.from({ length: count }, work),
      );
      return results.map((result) =>
        result.status === "rejected" ? String(result.reason) : "",
      );
    };
    const matching = (results: string[], text: RegExp) =>
      results.filter((result) => text.test(result)).length;
    try {
      await migrate(pool);
      const member = randomUUID();
      await pool.query(
        "INSERT INTO lux_local_people(id,email,sign_in_revision) VALUES($1,'member@example.test',$2)",
        [member, randomUUID()],
      );
      await resetPassword(
        new URL(await createPasswordReset(member)).searchParams.get("token")!,
        password,
      );
      const link = async () =>
        new URL(await createPasswordReset(member)).searchParams.get("token")!;
      const sso = (subject: string, email = `${subject}@example.test`) =>
        signInWithSso({
          issuer: "https://idp.example.test",
          subject,
          email,
          returnPath: "/",
        });
      const company = `workspace:${randomUUID()}`;
      await pool.query(
        "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Company',$2)",
        [company, localOwner("owner")],
      );
      const invite = async (
        address: string,
        invitedBy = "owner",
        owner = company,
      ) => {
        const value = token();
        await pool.query(
          "INSERT INTO lux_workspace_members(id,owner,actor,role) VALUES($1,$2,$3,'admin') ON CONFLICT DO NOTHING",
          [randomUUID(), owner, localOwner(invitedBy)],
        );
        await pool.query(
          `INSERT INTO lux_workspace_invitations(id,owner,email,token_hash,created_by,expires_at,role)
           VALUES($1,$2,$3,$4,$5,now()+interval '1 day','viewer')`,
          [randomUUID(), owner, address, digest(value), localOwner(invitedBy)],
        );
        return value;
      };
      const join = (invitation: string, chosen = password) =>
        createAccountFromInvitation("workspaceInvite", invitation, chosen);

      await t.test("links that don't work", async () => {
        const results = await attempts(() => join(token()));
        const checked = matching(results, /expired or was cancelled/);
        assert(checked >= 30 && checked <= 60, `${checked} were checked`);
        await signIn("member@example.test", password);
        await join(await invite("first@example.test"));
      });

      await t.test("one invitation", async () => {
        const invitation = await invite("second@example.test");
        const results = await attempts(() => join(invitation, "short"), 45);
        const checked = matching(results, /at least 12 characters/);
        assert(checked >= 10 && checked <= 20, `${checked} were checked`);
        await signIn("member@example.test", password);
        await join(await invite("third@example.test"));
      });

      await t.test("one inviter with several invitations", async () => {
        const invitations = await Promise.all(
          [1, 2, 3, 4, 5, 6].map((n) =>
            invite(`several-${n}@example.test`, member),
          ),
        );
        let next = 0;
        const results = await attempts(
          () => join(invitations[next++ % 6]!, "short"),
          60,
        );
        const checked = matching(results, /at least 12 characters/);
        assert(checked >= 20 && checked <= 40, `${checked} were checked`);
        const { rows } = await pool.query(
          "SELECT max(count) AS most FROM lux_request_rates WHERE owner='invited-account'",
        );
        assert(rows[0].most <= 20);
      });

      await t.test("invitations across companies", async (t) => {
        t.mock.timers.enable({
          apis: ["Date"],
          now: new Date("2027-01-05T12:00:00Z"),
        });
        const companies = Array.from(
          { length: 3 },
          () => `workspace:${randomUUID()}`,
        );
        await pool.query(
          "INSERT INTO lux_workspaces(owner,name,owner_actor) SELECT unnest($1::text[]),'Company',$2",
          [companies, localOwner("owner")],
        );
        const people = Array.from({ length: 3 }, () => randomUUID());
        await pool.query(
          "INSERT INTO lux_local_people(id,email,sign_in_revision) SELECT id,id::text||'@example.test',gen_random_uuid() FROM unnest($1::uuid[]) AS id",
          [people],
        );
        const attempt = async (person: number, company: number) =>
          join(
            await invite(
              `${randomUUID()}@example.test`,
              people[person],
              companies[company],
            ),
            "short",
          );
        for (const shared of ["inviter", "company"]) {
          await pool.query("DELETE FROM lux_request_rates");
          for (let i = 0; i < 20; i++)
            await assert.rejects(
              shared === "inviter" ? attempt(0, i % 2) : attempt(i % 2, 0),
              /at least 12 characters/,
            );
          await assert.rejects(
            shared === "inviter" ? attempt(0, 2) : attempt(2, 0),
            /Too many requests/,
          );
          await assert.rejects(attempt(2, 2), /at least 12 characters/);
        }
        await pool.query("DELETE FROM lux_request_rates");
        for (let i = 0; i < 60; i++)
          await assert.rejects(attempt(i % 3, i % 3), /at least 12 characters/);
        assert.equal(
          (
            await pool.query(
              "SELECT count FROM lux_request_rates WHERE owner='invited-account'",
            )
          ).rows[0].count,
          60,
        );
        const value = token();
        await pool.query(
          `INSERT INTO lux_finding_team_invites(owner,id,email,role,token_hash,created_by,expires_at)
           VALUES($1,$2,'queue@example.test','member',$3,'owner',now()+interval '1 day')`,
          [localOwner("owner"), randomUUID(), digest(value)],
        );
        await createAccountFromInvitation("findingInvite", value, password);
        await pool.query("DELETE FROM lux_request_rates");
      });

      await t.test("the server owner's invitations", async () => {
        await pool.query("DELETE FROM lux_request_rates");
        await pool.query(
          `INSERT INTO lux_request_rates(owner,bucket,window_start,count)
           SELECT 'invited-account','write',date_trunc('minute',now())+n*interval '1 minute',60
           FROM generate_series(0,1) n`,
        );
        await assert.rejects(
          join(await invite("later@example.test", member)),
          /Too many requests/,
        );
        await join(await invite("now@example.test"));
      });

      await t.test("reset links that don't work", async () => {
        const results = await attempts(() => resetPassword(token(), password));
        const checked = matching(results, /expired or was already used/);
        assert(checked >= 30 && checked <= 60, `${checked} were checked`);
        await signIn("member@example.test", password);
        await resetPassword(await link(), password);
      });

      await t.test("one reset link", async () => {
        const reset = await link();
        const results = await attempts(() => resetPassword(reset, "short"), 45);
        const checked = matching(results, /at least 12 characters/);
        assert(checked >= 10 && checked <= 20, `${checked} were checked`);
        await signIn("member@example.test", password);
        await resetPassword(await link(), password);
      });

      await t.test("single sign-on without an account here", async () => {
        const results = await attempts(() => sso("stranger"));
        const checked = matching(results, /no account for this address/);
        assert(checked >= 30 && checked <= 60, `${checked} were checked`);
        await signIn("member@example.test", password);
        await sso("member");
      });

      await t.test("one single sign-on account", async () => {
        const results = await attempts(() => sso("member"), 45);
        const checked = matching(results, /^$/);
        assert(checked >= 10 && checked <= 20, `${checked} signed in`);
        await signIn("member@example.test", password);
        await sso("owner");
      });

      await t.test("many invitations, reset links and accounts", async () => {
        const names = Array.from({ length: 125 }, (_, n) => `many-${n}`);
        const people = names.map(() => randomUUID());
        await pool.query(
          `INSERT INTO lux_local_people(id,email,sign_in_revision)
           SELECT p.id,p.name||'@example.test',gen_random_uuid() FROM unnest($1::uuid[],$2::text[]) p(id,name)`,
          [people, names],
        );
        // Each invitation is from someone else, and few are from one company.
        const companies = Array.from(
          { length: 7 },
          () => `workspace:${randomUUID()}`,
        );
        await pool.query(
          "INSERT INTO lux_workspaces(owner,name,owner_actor) SELECT unnest($1::text[]),'Company',$2",
          [companies, localOwner("owner")],
        );
        const invitations = await Promise.all(
          names.map((name, n) =>
            invite(`invited-${name}@example.test`, people[n], companies[n % 7]),
          ),
        );
        const resets = await Promise.all(
          people.map(async (id) =>
            new URL(await createPasswordReset(id)).searchParams.get("token")!,
          ),
        );
        // Each link and each account is used once.
        for (const [limit, use, allowed] of [
          [60, (n: number) => join(invitations[n]!, "short"), /12 characters/],
          [
            30,
            (n: number) => resetPassword(resets[n]!, "short"),
            /12 characters/,
          ],
          [30, (n: number) => sso(names[n]!), /^$/],
        ] as const) {
          let next = 0;
          const checked = matching(
            await attempts(() => use(next++), 2 * limit + 5),
            allowed,
          );
          assert(
            checked >= limit && checked <= 2 * limit,
            `${checked} were checked`,
          );
          await signIn("member@example.test", password);
        }
      });

      const wrong = "not the password";
      const guess = (address: string) => signIn(address, wrong);
      const refused = /don't match|password is incorrect/;
      const owner = () =>
        signIn("owner@example.test", process.env.LUX_OWNER_PASSWORD!);
      let person = 0;
      const anyone = () => `person-${++person}@example.test`;

      await t.test("guesses at one address", async () => {
        const results = await attempts(() => guess("member@example.test"), 45);
        const checked = matching(results, refused);
        assert(checked >= 10 && checked <= 20, `${checked} were checked`);
        await assert.rejects(guess(anyone()), refused);
        await owner();

        // Changing a password checks the current one, so it shares the limit.
        let next = 0;
        const mixed = await attempts(
          () =>
            next++ % 2
              ? guess("member@example.test")
              : changePassword(member, wrong, password),
          45,
        );
        const both = matching(mixed, refused);
        assert(both >= 10 && both <= 20, `${both} were checked`);
      });

      await t.test("capitals and spaces in an address", async () => {
        for (const address of ["member@example.test", "nobody@example.test"]) {
          const forms = [
            address,
            address.toUpperCase(),
            ` ${address} `,
            address.replace("m", "M"),
          ];
          let next = 0;
          const results = await attempts(
            () => guess(forms[next++ % forms.length]!),
            45,
          );
          const checked = matching(results, refused);
          assert(checked >= 10 && checked <= 20, `${checked} were checked`);
          const { rows } = await pool.query(
            "SELECT count(DISTINCT owner)::int AS counters FROM lux_request_rates WHERE owner LIKE 'password-sign-in:%'",
          );
          assert.equal(rows[0].counters, 1);
        }
      });

      await t.test("guesses at the owner's address", async () => {
        const results = await attempts(() => guess("owner@example.test"), 45);
        const checked = matching(results, refused);
        assert(checked >= 10 && checked <= 20, `${checked} were checked`);
        await signIn("member@example.test", password);
      });

      await t.test("guesses at many addresses", async () => {
        const results = await attempts(() => guess(anyone()), 130);
        const checked = matching(results, refused);
        assert(checked >= 50 && checked <= 120, `${checked} were checked`);
        // Unknown addresses share a fixed number of counters, spread evenly.
        const { rows } = await pool.query(
          "SELECT count(DISTINCT owner)::int AS counters FROM lux_request_rates WHERE owner LIKE 'password-sign-in:%'",
        );
        assert(rows[0].counters > 110, `${rows[0].counters} counters`);
        // The owner and signed-in people have separate limits.
        await owner();
        await changePassword(member, password, password);
      });

      await t.test("the limit for everyone", async () => {
        const answer = (address: string) =>
          guess(address).then(
            () => "",
            (error: unknown) => String(error),
          );
        const window = "date_trunc('minute',now())";
        const full = (key: string, count: number) =>
          pool.query(
            `INSERT INTO lux_request_rates(owner,bucket,window_start,count)
             SELECT $1,'write',${window}+n*interval '1 minute',$2 FROM generate_series(0,1) n`,
            [key, count],
          );
        const used = async () =>
          Number(
            (
              await pool.query(
                "SELECT sum(count) AS used FROM lux_request_rates WHERE owner='password-sign-in'",
              )
            ).rows[0].used,
          );
        // Every address counts and gets the same answer.
        await pool.query("DELETE FROM lux_request_rates");
        for (const address of [anyone(), "owner@example.test"])
          assert.match(await answer(address), refused);
        assert.equal(await used(), 2);
        await pool.query("DELETE FROM lux_request_rates");
        await full("password-sign-in", 60);
        for (const address of [
          anyone(),
          "member@example.test",
          "owner@example.test",
        ])
          assert.match(await answer(address), /Too many requests/);
        await assert.rejects(
          signIn("member@example.test", password),
          /Too many requests/,
        );
        await owner();

        // Each account has its own counter.
        await pool.query("DELETE FROM lux_request_rates");
        await pool.query(
          `INSERT INTO lux_request_rates(owner,bucket,window_start,count)
           SELECT 'password-sign-in:'||c,'write',${window}+n*interval '1 minute',10
           FROM generate_series(0,16383) c,generate_series(0,1) n`,
        );
        assert.match(await answer(anyone()), /Too many requests/);
        await signIn("member@example.test", password);
        await changePassword(member, password, password);
        await owner();
      });

      await t.test("old counts are removed", async () => {
        await pool.query("DELETE FROM lux_request_rates");
        await pool.query(
          `INSERT INTO lux_request_rates(owner,bucket,window_start,count)
           SELECT 'count-'||n,'write',now()-n*interval '10 hours',1 FROM generate_series(0,9) n`,
        );
        await dispatch(undefined, undefined, false);
        const { rows } = await pool.query(
          "SELECT owner FROM lux_request_rates WHERE owner LIKE 'count-%' ORDER BY owner",
        );
        assert.deepEqual(
          rows.map((row) => row.owner),
          ["count-0", "count-1", "count-2", "count-3", "count-4"],
        );
      });

      await t.test("recent counts stay", async () => {
        await pool.query("DELETE FROM lux_request_rates");
        await pool.query(
          `INSERT INTO lux_request_rates(owner,bucket,window_start,count)
           VALUES('shared','read',now()-interval '1439 minutes',7),
             ('shared','write',now()-interval '2 hours',1)`,
        );
        await enforceRate(pool, {
          key: "shared",
          bucket: "write",
          limit: 5,
          storage: "refuse",
        });
        await dispatch(undefined, undefined, false);
        const { rows } = await pool.query(
          "SELECT bucket,count::int FROM lux_request_rates WHERE owner='shared' ORDER BY bucket",
        );
        assert.deepEqual(rows, [
          { bucket: "read", count: 7 },
          { bucket: "write", count: 1 },
        ]);
      });

      await t.test("old counts are removed in steps", async () => {
        const add = async (rows: number) => {
          await pool.query("DELETE FROM lux_request_rates");
          await pool.query(
            `INSERT INTO lux_request_rates(owner,bucket,window_start,count)
             SELECT 'count-'||n,'write',now()-interval '3 days',1 FROM generate_series(1,$1::int) n`,
            [rows],
          );
        };
        const left = async () =>
          (await pool.query("SELECT 1 FROM lux_request_rates")).rowCount;
        await add(12000);
        const steps: (number | null)[] = [];
        await removeOldRequestCounts({
          query: async (sql: string, values: unknown[]) => {
            const result = await pool.query(sql, values);
            steps.push(result.rowCount);
            return result;
          },
        } as unknown as typeof pool);
        assert.deepEqual(steps, [5000, 5000, 2000]);
        assert.equal(await left(), 0);
        // One call takes at most 20 steps.
        await add(205);
        await removeOldRequestCounts(pool, new Date(), 10);
        assert.equal(await left(), 5);
        await pool.query("DELETE FROM lux_request_rates");
      });

      await t.test("each address does the same work", async () => {
        await pool.query("DELETE FROM lux_request_rates");
        await assert.rejects(guess(anyone()));
        // Taken in turns, and the fastest of each, so a busy computer slows both.
        let [other, own] = [Infinity, Infinity];
        const time = async (address: string) => {
          const start = performance.now();
          await assert.rejects(guess(address), refused);
          return performance.now() - start;
        };
        for (let n = 0; n < 7; n++) {
          other = Math.min(other, await time(anyone()));
          own = Math.min(own, await time("owner@example.test"));
        }
        assert(own > other / 2, `${own} ms, others ${other} ms`);
      });
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);
