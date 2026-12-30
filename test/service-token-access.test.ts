// Checks which service tokens and invitations work as the administrator who
// created them changes role, leaves or loses their account, and that other
// tokens and other people's invitations are left alone.
import { savedAddresses, unverifiedAddresses } from "./clerk-accounts.ts";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import {
  authenticateCustomer,
  createToken,
  type CustomerAccess,
} from "../src/customer-access.ts";
import { digest } from "../src/secrets.ts";
import { PostgresStore } from "../src/postgres.ts";
import { endAdministratorAccessEverywhere } from "../src/administrator-access.ts";
import { revokeActorWorkspaces } from "../src/workspaces.ts";
import {
  createFindingTeamInvite,
  findingTeam,
  removeFindingTeamMember,
} from "../src/finding-queue.ts";

const person = () => `user_${randomUUID().replaceAll("-", "")}`;
const email = (user: string) => `${user}@example.test`;

test(
  "administrator tokens follow the person who created them",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const f = await enterpriseFixture("service-token-access");
    t.after(() => f.close());
    const alice = person();
    const company = async (owner = alice) => {
      const workspace = (
        await f.call(owner, "/workspaces", "POST", { name: "Acme" })
      ).data.owner as string;
      const bob = person();
      const invited = await f.call(
        owner,
        "/workspace/invitations",
        "POST",
        { email: email(bob), role: "admin" },
        workspace,
      );
      const joined = await f.call(
        bob,
        "/workspace/invitations/accept",
        "POST",
        { token: invited.data.token },
      );
      assert.equal(joined.status, 200);
      const { members } = (
        await f.call(owner, "/workspace", "GET", undefined, workspace)
      ).data;
      const member = members.find(
        (m: { actor: string }) => m.actor === `clerk:${bob}`,
      ).id as string;
      const change = async (method: string, role?: string) =>
        assert.equal(
          (
            await f.call(
              owner,
              `/workspace/members/${member}`,
              method,
              role ? { role } : undefined,
              workspace,
            )
          ).status,
          200,
        );
      return { workspace, bob, change };
    };
    type Caller = { user: string; workspace?: string; access?: CustomerAccess };
    const as = (
      { user, workspace, access }: Caller,
      path: string,
      method = "GET",
      body?: unknown,
    ) => f.call(user, path, method, body, workspace, access);
    const account = async (by: Caller, role = "admin") => {
      const made = await as(by, "/workspace/service-accounts", "POST", {
        name: "CI",
        role,
      });
      assert.equal(made.status, 201);
      return made.data.id as string;
    };
    const token = async (
      by: Caller,
      id: string,
      scopes = ["admin", "read"],
      replaceTokenId?: string,
    ) => {
      const made = await as(
        by,
        `/workspace/service-accounts/${id}/tokens`,
        "POST",
        { name: "CI", scopes, expiresInDays: 1, replaceTokenId },
      );
      assert.equal(made.status, 201);
      const authenticate = () =>
        authenticateCustomer(
          new Request("http://localhost:3100/api/v1/state", {
            headers: { authorization: `Bearer ${made.data.token}` },
          }),
        );
      const access = await authenticate();
      const caller: Caller = { user: by.user, access };
      // A new request, and one that was let in just before.
      const works = async () => {
        const fresh = await authenticate().then(
          () => true,
          (error) => {
            assert.equal(error.status, 401);
            return false;
          },
        );
        const waiting = (await as(caller, "/workspace")).status === 200;
        assert.equal(waiting, fresh);
        return fresh;
      };
      return { id: made.data.id as string, caller, works };
    };
    const invite = async (by: Caller, address: string) => {
      const made = await as(by, "/workspace/invitations", "POST", {
        email: address,
      });
      assert.equal(made.status, 201);
      return made.data.id as string;
    };
    const open = async (...ids: string[]) =>
      (
        await f.pool.query(
          "SELECT id FROM lux_workspace_invitations WHERE id=ANY($1::uuid[]) AND revoked_at IS NULL",
          [ids],
        )
      ).rows.map((row) => row.id as string);
    const restore = (workspace: string) =>
      f.pool.query(
        "UPDATE lux_customer_tokens SET revoked_at=NULL WHERE owner=$1",
        [workspace],
      );

    // Tokens without a recorded creator.
    const forgetOrigins = (workspace: string) =>
      f.pool.query(
        "UPDATE lux_customer_tokens SET issuance_key=split_part(issuance_key,':',1)||':'||split_part(issuance_key,':',2) WHERE owner=$1",
        [workspace],
      );
    for (const [name, end] of [
      [
        "removed",
        (c: Awaited<ReturnType<typeof company>>) => c.change("DELETE"),
      ],
      [
        "made an operator",
        (c: Awaited<ReturnType<typeof company>>) =>
          c.change("PATCH", "operator"),
      ],
    ] as const)
      for (const older of [false, true])
        await t.test(
          `the creator is ${name}${older ? ", older tokens" : ""}`,
          async () => {
            const c = await company();
            const [a, b] = [alice, c.bob].map((user) => ({
              user,
              workspace: c.workspace,
            })) as [Caller, Caller];
            const shared = await account(a);
            const bobs = await account(b);
            // On Bob's account and on Alice's, then two steps further.
            const direct = await token(b, bobs);
            const onShared = await token(b, shared);
            const next = await account(onShared.caller);
            const second = await token(onShared.caller, next);
            const third = await token(
              second.caller,
              await account(second.caller),
            );
            const plain = await token(b, bobs, ["read", "run"]);
            const plainNext = await token(second.caller, next, ["read"]);
            const alices = await token(a, await account(a));
            const alicesOnBobs = await token(a, bobs);
            const sent = [
              await invite(direct.caller, email(person())),
              await invite(onShared.caller, email(person())),
              await invite(third.caller, email(person())),
            ];
            const kept = await invite(alices.caller, email(person()));

            if (older) await forgetOrigins(c.workspace);
            await end(c);
            const states = async () =>
              Promise.all(
                [direct, onShared, second, third, plain, plainNext, alices].map(
                  (item) => item.works(),
                ),
              );
            const expected = [false, false, false, false, true, true, true];
            assert.deepEqual(await states(), expected);
            assert(await alicesOnBobs.works());
            assert.deepEqual(await open(...sent, kept), [kept]);
            const { rows } = await f.pool.query(
              "SELECT resources FROM lux_workspace_audit WHERE owner=$1 ORDER BY id DESC LIMIT 1",
              [c.workspace],
            );
            assert.equal(
              rows[0].resources.filter(
                (r: { kind: string }) => r.kind === "service-token",
              ).length,
              4,
            );
            // The check at use gives the same answer on its own.
            await restore(c.workspace);
            assert.deepEqual(await states(), expected);
            assert(await alicesOnBobs.works());
          },
        );

    await t.test("a replaced token's successors", async () => {
      const c = await company();
      const b = { user: c.bob, workspace: c.workspace };
      const id = await account(b);
      const first = await token(b, id);
      const second = await token(first.caller, id, undefined, first.id);
      assert.equal(await first.works(), false);
      assert.equal(await second.works(), true);
      // Replacing a token makes it the replacer's.
      const mine = await token(b, id);
      const alices = await token(
        { user: alice, workspace: c.workspace },
        id,
        undefined,
        mine.id,
      );
      await c.change("DELETE");
      assert.equal(await second.works(), false);
      assert.equal(await alices.works(), true);
      const { rows } = await f.pool.query(
        "SELECT revoked_at FROM lux_customer_tokens WHERE id=$1",
        [second.id],
      );
      assert(rows[0].revoked_at);
    });

    await t.test(
      "an unchanged administrator, and an unknown creator",
      async () => {
        const c = await company();
        const b = { user: c.bob, workspace: c.workspace };
        const kept = await token(b, await account(b));
        await c.change("PATCH", "admin");
        assert.equal(await kept.works(), true);
        // Lux can't tell who created this one.
        await f.pool.query(
          "UPDATE lux_customer_tokens SET issuance_key=NULL WHERE id=$1",
          [kept.id],
        );
        assert.equal(await kept.works(), false);
      },
    );

    await t.test("two companies are separate", async () => {
      const c = await company();
      const other = (await f.call(c.bob, "/workspaces", "POST", { name: "B" }))
        .data.owner as string;
      const b = { user: c.bob, workspace: other };
      const kept = await token(b, await account(b));
      await c.change("DELETE");
      assert.equal(await kept.works(), true);
      // A deleted account ends it in every company.
      await revokeActorWorkspaces(`clerk:${c.bob}`);
      assert.equal(await kept.works(), false);
    });

    await t.test("a blocked account", async () => {
      const c = await company();
      const b = { user: c.bob, workspace: c.workspace };
      const stopped = await token(b, await account(b));
      await endAdministratorAccessEverywhere(`clerk:${c.bob}`);
      assert.equal(await stopped.works(), false);
    });

    await t.test("invitations to the person who leaves", async () => {
      const c = await company();
      const a = { user: alice, workspace: c.workspace };
      const second = `${randomUUID()}@example.test`;
      const earlier = `${randomUUID()}@example.test`;
      savedAddresses.set(c.bob, [email(c.bob), second]);
      await f.pool.query(
        "UPDATE lux_workspace_invitations SET email=$2 WHERE owner=$1 AND accepted_by=$3",
        [c.workspace, earlier, `clerk:${c.bob}`],
      );
      const theirs = [await invite(a, second), await invite(a, earlier)];
      const kept = await invite(a, email(person()));
      const elsewhere = await company();
      const other = await invite(
        { user: alice, workspace: elsewhere.workspace },
        second,
      );
      await c.change("PATCH", "viewer");
      assert.equal((await open(...theirs)).length, 2);
      await c.change("DELETE");
      assert.deepEqual(
        (await open(...theirs, kept, other)).sort(),
        [kept, other].sort(),
      );
      // Alice can invite them again on purpose.
      const again = await invite(a, second);
      assert.deepEqual(await open(again), [again]);
    });

    await t.test("invitations by address when someone leaves", async () => {
      const c = await company();
      const a = { user: alice, workspace: c.workspace };
      const carol = person();
      const second = `${randomUUID()}@example.test`;
      savedAddresses.set(c.bob, [email(c.bob), second, email(carol)]);
      unverifiedAddresses.add(email(carol));
      const own = await invite(a, second);
      const carols = await invite(a, email(carol));
      await c.change("DELETE");
      assert.deepEqual(await open(own, carols), [carols]);

      // The same in a findings queue.
      const queue = (address: string) =>
        as({ user: alice }, "/findings/team/invites", "POST", {
          email: address,
        });
      const token = (made: Awaited<ReturnType<typeof queue>>) =>
        new URL(made.data.inviteUrl).searchParams.get("token");
      const accept = async (
        user: string,
        made: Awaited<ReturnType<typeof queue>>,
      ) =>
        (
          await as({ user }, "/findings/team/invites/accept", "POST", {
            token: token(made),
          })
        ).status;
      assert.equal(await accept(c.bob, await queue(email(c.bob))), 200);
      const waiting = await queue(email(carol));
      const removed = await as(
        { user: alice },
        `/findings/team/members/${c.bob}`,
        "DELETE",
      );
      assert.equal(removed.status, 200);
      assert.equal(await accept(carol, waiting), 200);

      // The address a company directory saved for a member.
      for (const [verified, left] of [
        [false, 200],
        [true, 404],
      ] as const) {
        const dan = person();
        const erin = person();
        const main = email(erin);
        assert.equal(await accept(dan, await queue(email(dan))), 200);
        await f.pool.query(
          "INSERT INTO lux_workspace_members(id,owner,actor,email,role,directory_managed) VALUES($1,$2,$3,$4,'viewer',true)",
          [randomUUID(), c.workspace, `clerk:${dan}`, main],
        );
        savedAddresses.set(dan, [email(dan), main]);
        if (!verified) unverifiedAddresses.add(main);
        const sent = await queue(main);
        const gone = await as(
          { user: alice },
          `/findings/team/members/${dan}`,
          "DELETE",
        );
        assert.equal(gone.status, 200);
        assert.equal(await accept(erin, sent), left);
      }
    });

    await t.test("removal when the address lookup fails", async () => {
      const c = await company();
      const a = { user: alice, workspace: c.workspace };
      savedAddresses.set(c.bob, "unavailable");
      const known = await invite(a, `${randomUUID()}@example.test`);
      await c.change("DELETE");
      assert.deepEqual(await open(known), [known]);
    });

    await t.test("tokens that were not in use at the time", async () => {
      const c = await company();
      const a = { user: alice, workspace: c.workspace };
      const b = { user: c.bob, workspace: c.workspace };
      const id = await account(a);
      const alices = await token(a, id);
      // Bob's own token ended first, and his other one can't create anything.
      const bobs = await token(b, id);
      await token(b, id, ["read"]);
      await f.call(
        alice,
        `/tokens/${bobs.id}`,
        "DELETE",
        undefined,
        c.workspace,
      );
      assert.equal(await bobs.works(), false);
      const next = await token(alices.caller, id);
      const sent = await invite(alices.caller, email(person()));
      await c.change("DELETE");
      assert.equal(await next.works(), true);
      assert.deepEqual(await open(sent), [sent]);
    });

    await t.test("one service account with several creators", async () => {
      const c = await company();
      const a = { user: alice, workspace: c.workspace };
      const b = { user: c.bob, workspace: c.workspace };
      const id = await account(a);
      const [alices, bobs] = [await token(a, id), await token(b, id)];
      const next = await token(alices.caller, id);
      const renewed = await token(next.caller, id, undefined, next.id);
      const theirs = await token(bobs.caller, id);
      await c.change("DELETE");
      assert.deepEqual(
        await Promise.all(
          [alices, renewed, bobs, theirs].map((t) => t.works()),
        ),
        [true, true, false, false],
      );

      // Tokens without a recorded creator.
      const d = await company();
      const mine = { user: alice, workspace: d.workspace };
      const shared = await account(mine);
      const parent = await token(mine, shared);
      await token({ user: d.bob, workspace: d.workspace }, shared);
      const older = await token(parent.caller, shared);
      await forgetOrigins(d.workspace);
      const after = await token(older.caller, shared, undefined, older.id);
      const { rows } = await f.pool.query(
        "SELECT split_part(issuance_key,':',3) AS origin FROM lux_customer_tokens WHERE id=$1",
        [after.id],
      );
      assert.equal(rows[0].origin, "");
      await d.change("DELETE");
      assert.equal(await after.works(), false);
      assert.equal(await parent.works(), true);
    });

    await t.test("a token that renews itself many times", async () => {
      const c = await company();
      const a = { user: alice, workspace: c.workspace };
      const id = await account(a);
      let current = await token(a, id);
      for (let step = 0; step < 2; step++)
        current = await token(current.caller, id, undefined, current.id);
      await forgetOrigins(c.workspace);
      for (let step = 0; step < 4; step++)
        current = await token(current.caller, id, undefined, current.id);
      const { rows } = await f.pool.query(
        "SELECT split_part(issuance_key,':',3) AS origin FROM lux_customer_tokens WHERE owner=$1 ORDER BY created_at",
        [c.workspace],
      );
      assert.deepEqual(
        rows.map((row) => row.origin),
        ["", "", "", ...Array(4).fill(digest(`clerk:${alice}`))],
      );
      assert.equal(await current.works(), true);
    });

    await t.test("the same request twice", async () => {
      const c = await company();
      const a = { user: alice, workspace: c.workspace };
      const id = await account(a);
      const { caller } = await token(a, id);
      const key = randomUUID();
      const request = () =>
        f.call(
          alice,
          `/workspace/service-accounts/${id}/tokens`,
          "POST",
          { name: "Again", scopes: ["read"], expiresInDays: 1 },
          undefined,
          caller.access,
          { "idempotency-key": key },
        );
      const first = await request();
      assert.equal(first.status, 201);
      assert.deepEqual(
        [(await request()).status, (await request()).data.id],
        [409, first.data.id],
      );
      await forgetOrigins(c.workspace);
      assert.equal((await request()).status, 409);
    });

    await t.test("a block waits for a company's other changes", async () => {
      const c = await company();
      const b = { user: c.bob, workspace: c.workspace };
      const made = await token(b, await account(b));
      const client = await f.pool.connect();
      try {
        // Another change holds the company's lock.
        await client.query("BEGIN");
        await client.query(
          "SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
          [c.workspace],
        );
        const { rows } = await client.query(
          "INSERT INTO lux_customer_tokens(id,owner,name,token_hash,scopes,expires_at,service_account_id,issuance_key) SELECT gen_random_uuid(),owner,name,gen_random_uuid(),scopes,expires_at,service_account_id,issuance_key||'x' FROM lux_customer_tokens WHERE id=$1 RETURNING id",
          [made.id],
        );
        const ending = endAdministratorAccessEverywhere(`clerk:${c.bob}`);
        const deadline = Date.now() + 8000;
        while (
          !(
            await f.pool.query(
              "SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())",
            )
          ).rowCount
        ) {
          assert(Date.now() < deadline, "The block did not wait.");
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        await client.query("COMMIT");
        await ending;
        const active = await f.pool.query(
          "SELECT 1 FROM lux_customer_tokens WHERE id=ANY($1::uuid[]) AND revoked_at IS NULL",
          [[made.id, rows[0].id]],
        );
        assert.equal(active.rowCount, 0);
      } finally {
        client.release();
      }
    });

    await t.test("each company is handled on its own", async () => {
      const [owner, bob] = [person(), person()];
      const companies: {
        workspace: string;
        made: Awaited<ReturnType<typeof token>>;
      }[] = [];
      for (const name of ["one", "two", "three"]) {
        const workspace = (await f.call(owner, "/workspaces", "POST", { name }))
          .data.owner as string;
        const invited = await f.call(
          owner,
          "/workspace/invitations",
          "POST",
          { email: email(bob), role: "admin" },
          workspace,
        );
        await f.call(bob, "/workspace/invitations/accept", "POST", {
          token: invited.data.token,
        });
        const by = { user: bob, workspace };
        companies.push({ workspace, made: await token(by, await account(by)) });
      }
      // Companies are done in this order, so the first one fails.
      companies.sort((a, b) => (a.workspace < b.workspace ? -1 : 1));
      const working = () =>
        Promise.all(companies.map(({ made }) => made.works()));
      const block = () => endAdministratorAccessEverywhere(`clerk:${bob}`);
      await f.pool.query(
        `CREATE FUNCTION lux_test_refuse() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN RAISE EXCEPTION 'This company fails.'; END $$;
         CREATE TRIGGER lux_test_refuse BEFORE UPDATE ON lux_customer_tokens
         FOR EACH ROW WHEN (NEW.revoked_at IS NOT NULL AND NEW.owner='${companies[0]!.workspace}')
         EXECUTE FUNCTION lux_test_refuse()`,
      );
      try {
        await assert.rejects(block(), /This company fails/);
        assert.deepEqual(await working(), [true, false, false]);
      } finally {
        await f.pool.query("DROP FUNCTION lux_test_refuse CASCADE");
      }
      await block();
      assert.deepEqual(await working(), [false, false, false]);
    });

    await t.test("a personal token", async () => {
      const user = person();
      const { token: value } = await createToken(
        new PostgresStore(`clerk:${user}`, f.pool),
        { name: "Mine", scopes: ["admin", "read"], expiresInDays: 1 },
      );
      const access = await authenticateCustomer(
        new Request("http://localhost:3100/api/v1/state", {
          headers: { authorization: `Bearer ${value}` },
        }),
      );
      assert.equal(access.owner, `clerk:${user}`);
    });

    await t.test("invitations after a deleted account", async () => {
      const c = await company();
      const a = { user: alice, workspace: c.workspace };
      const second = `${randomUUID()}@example.test`;
      savedAddresses.set(c.bob, [email(c.bob), second]);
      const theirs = await invite(a, second);
      const kept = await invite(a, email(person()));
      await revokeActorWorkspaces(`clerk:${c.bob}`);
      assert.deepEqual(await open(theirs, kept), [kept]);
    });

    await t.test("invitations after leaving a findings queue", async () => {
      const queue = new PostgresStore(`clerk:${alice}`, f.pool);
      const bob = person();
      const second = `${randomUUID()}@example.test`;
      savedAddresses.set(bob, [email(bob), second]);
      await f.pool.query(
        "INSERT INTO lux_finding_team_members(owner,user_id,email,role) VALUES($1,$2,$3,'member')",
        [queue.owner, bob, email(bob)],
      );
      const send = (address: string) =>
        createFindingTeamInvite(
          queue,
          alice,
          { email: address },
          "https://lux.example.test",
        );
      await send(second);
      const kept = await send(email(person()));
      await removeFindingTeamMember(queue, bob, alice);
      assert.deepEqual(
        (await findingTeam(queue)).invitations.map((item) => item.id),
        [kept.id],
      );
    });

    await t.test("the token list agrees with what works", async () => {
      const c = await company();
      const a = { user: alice, workspace: c.workspace };
      const b = { user: c.bob, workspace: c.workspace };
      const id = await account(a);
      const alices = await token(a, id);
      const bobs = await token(b, id);
      const reader = await token(b, id, ["read"]);
      const chained = await token(bobs.caller, await account(a));
      const unknown = await token(a, await account(a));
      await forgetOrigins(c.workspace);
      const list = async () => {
        const { data } = await as(a, "/workspace/service-accounts");
        return new Map<string, { stopped: boolean; creators: unknown[] }>(
          data.tokens.map((item: { id: string }) => [item.id, item]),
        );
      };
      const all = [alices, bobs, reader, chained, unknown];
      const agrees = async (working: boolean[]) => {
        assert.deepEqual(
          await Promise.all(all.map((item) => item.works())),
          working,
        );
        const listed = await list();
        assert.deepEqual(
          all.map((item) => !listed.get(item.id)!.stopped),
          working,
        );
      };
      await agrees([true, true, true, true, true]);
      await c.change("DELETE");
      await restore(c.workspace);
      await f.pool.query(
        "UPDATE lux_customer_tokens SET issuance_key='unknown:'||id WHERE id=$1",
        [unknown.id],
      );
      await agrees([true, false, true, false, false]);
      assert.deepEqual((await list()).get(unknown.id)!.creators, []);
    });

    await t.test("who last received a connector's token", async () => {
      const owner = person();
      const c = await company(owner);
      const a = { user: owner, workspace: c.workspace };
      const b = { user: c.bob, workspace: c.workspace };
      const connector = async (by: Caller, name: string) => {
        const made = await as(by, "/workspace/connectors", "POST", {
          name,
          origins: ["https://intranet.example.test"],
          image: `sha256:${"a".repeat(64)}`,
          capacity: 1,
        });
        assert.equal(made.status, 200);
        return made.data.id as string;
      };
      const rotate = async (by: Caller, id: string) =>
        assert.equal(
          (await as(by, `/workspace/connectors/${id}/rotate`, "POST", {}))
            .status,
          200,
        );
      await rotate(b, await connector(a, "one"));
      await rotate(a, await connector(b, "two"));
      await connector(b, "three");
      const { members } = (await as(a, "/workspace")).data;
      const id = (user: string) =>
        members.find((m: { actor: string }) => m.actor === `clerk:${user}`).id;
      const holders = async (by: Caller) =>
        (await as(by, "/workspace/connectors")).data.map(
          (item: {
            name: string;
            tokenCreatedBy?: { memberId: string; email: string | null } | null;
          }) => [item.name, item.tokenCreatedBy],
        );
      assert.deepEqual(await holders(a), [
        ["one", { memberId: id(c.bob), email: email(c.bob) }],
        ["two", { memberId: id(owner), email: email(owner) }],
        ["three", { memberId: id(c.bob), email: email(c.bob) }],
      ]);
      await f.pool.query("DELETE FROM lux_workspace_audit WHERE owner=$1", [
        c.workspace,
      ]);
      assert.deepEqual(await holders(a), [
        ["one", null],
        ["two", null],
        ["three", null],
      ]);
      // Only administrators see it.
      await c.change("PATCH", "operator");
      assert.deepEqual(await holders(b), [
        ["one", undefined],
        ["two", undefined],
        ["three", undefined],
      ]);
    });

    await t.test("a self-hosted server", async () => {
      process.env.LUX_IDENTITY = "local";
      try {
        const { removePerson } = await import("../src/local-accounts.ts");
        const bob = randomUUID();
        const address = `${bob}@example.test`;
        await f.pool.query(
          "INSERT INTO lux_local_people(id,email,sign_in_revision) VALUES($1,$2,$3)",
          [bob, address, randomUUID()],
        );
        const make = async (joined: boolean) => {
          const workspace = `workspace:${randomUUID()}`;
          await f.pool.query(
            "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Acme','local:owner')",
            [workspace],
          );
          await f.pool.query(
            "INSERT INTO lux_workspace_members(id,owner,actor,email,role) SELECT gen_random_uuid(),$1,actor,NULL,'admin' FROM unnest($2::text[]) actor",
            [workspace, ["local:owner", ...(joined ? [`local:${bob}`] : [])]],
          );
          return workspace;
        };
        const [workspace, second] = [await make(true), await make(false)];
        const id = randomUUID();
        await f.pool.query(
          "INSERT INTO lux_workspace_service_accounts(id,owner,name,role,created_by) VALUES($1,$2,'CI','admin','local:owner')",
          [id, workspace],
        );
        const makeToken = async (creator: string) => {
          const value = `lux_${randomBytes(32).toString("base64url")}`;
          await f.pool.query(
            "INSERT INTO lux_customer_tokens(id,owner,name,token_hash,scopes,expires_at,service_account_id,issuance_key) VALUES(gen_random_uuid(),$1,'CI',$2,'{admin,read}',now()+interval '1 day',$3,$4)",
            [
              workspace,
              digest(value),
              id,
              `${digest(creator)}:${randomUUID()}`,
            ],
          );
          return () =>
            authenticateCustomer(
              new Request("http://localhost:3100/api/v1/state", {
                headers: { authorization: `Bearer ${value}` },
              }),
            ).then(
              () => true,
              () => false,
            );
        };
        const [theirs, owners] = [
          await makeToken(`local:${bob}`),
          await makeToken("local:owner"),
        ];
        const invitation = randomUUID();
        await f.pool.query(
          "INSERT INTO lux_workspace_invitations(id,owner,email,token_hash,created_by,expires_at,role) VALUES($1,$2,$3,$4,'local:owner',now()+interval '7 days','viewer')",
          [invitation, second, address, randomUUID()],
        );
        assert.deepEqual([await theirs(), await owners()], [true, true]);
        await removePerson(bob);
        assert.deepEqual([await theirs(), await owners()], [false, true]);
        assert.deepEqual(await open(invitation), []);
        // The account check works without the member's own row.
        await restore(workspace);
        await f.pool.query(
          "UPDATE lux_workspace_members SET revoked_at=NULL WHERE owner=$1",
          [workspace],
        );
        assert.equal(await theirs(), false);
      } finally {
        delete process.env.LUX_IDENTITY;
      }
    });
  },
);
