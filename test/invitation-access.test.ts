// Checks who can use an invitation as roles, members and service accounts
// change, and that one person's change leaves other people's invitations alone.
import { blockedAccounts, deletedAccounts } from "./clerk-accounts.ts";
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { authenticateCustomer } from "../src/customer-access.ts";
import { digest } from "../src/secrets.ts";
import { PostgresStore } from "../src/postgres.ts";
import {
  acceptFindingTeamInvite,
  createFindingTeamInvite,
  findingTeam,
  removeFindingTeamMember,
} from "../src/finding-queue.ts";

const ended =
  "This invitation has expired or was cancelled. Ask for a new link.";
const person = () => `user_${randomUUID().replaceAll("-", "")}`;
const email = (user: string) => `${user}@example.test`;

test(
  "an invitation works only while its maker may invite people",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    process.env.CLERK_WEBHOOK_SIGNING_SECRET = `whsec_${Buffer.alloc(32, 3).toString("base64")}`;
    const f = await enterpriseFixture("invitation-access");
    const { clerkWebhook } = await import("../src/clerk-webhook.ts");
    t.after(() => f.close());

    const alice = person();
    const invite = async (
      by: string,
      workspace: string,
      invited: string,
      role = "admin",
    ) => {
      const made = await f.call(
        by,
        "/workspace/invitations",
        "POST",
        { email: email(invited), role },
        workspace,
      );
      assert.equal(made.status, 201);
      return made.data.token as string;
    };
    const accept = (invited: string, token: string) =>
      f.call(invited, "/workspace/invitations/accept", "POST", { token });
    const refused = async (invited: string, token: string) => {
      const preview = await f.call(
        invited,
        "/workspace/invitations/preview",
        "POST",
        { token },
      );
      const used = await accept(invited, token);
      assert.deepEqual(
        [preview.status, preview.data.error, used.status, used.data.error],
        [404, ended, 404, ended],
      );
    };
    const details = async (workspace: string) =>
      (await f.call(alice, "/workspace", "GET", undefined, workspace)).data;
    // A company with Alice as its owner and Bob as an administrator.
    const company = async () => {
      const workspace = (
        await f.call(alice, "/workspaces", "POST", { name: "Acme" })
      ).data.owner as string;
      const bob = person();
      const joined = await accept(bob, await invite(alice, workspace, bob));
      assert.equal(joined.status, 200);
      const member = (await details(workspace)).members.find(
        (m: { actor: string }) => m.actor === `clerk:${bob}`,
      ).id as string;
      const change = (method: string, body?: unknown) =>
        f.call(alice, `/workspace/members/${member}`, method, body, workspace);
      return { workspace, bob, change };
    };
    // An administrator service account that Bob made, and its API access.
    const service = async (
      by: string,
      workspace: string,
      existing?: string,
    ) => {
      const id =
        existing ??
        ((
          await f.call(
            by,
            "/workspace/service-accounts",
            "POST",
            { name: "CI", role: "admin" },
            workspace,
          )
        ).data.id as string);
      const issued = await f.call(
        by,
        `/workspace/service-accounts/${id}/tokens`,
        "POST",
        { name: "CI", scopes: ["admin", "read"], expiresInDays: 1 },
        workspace,
      );
      assert.equal(issued.status, 201);
      const access = await authenticateCustomer(
        new Request("http://localhost:3100/api/v1/state", {
          headers: { authorization: `Bearer ${issued.data.token}` },
        }),
      );
      const inviteAs = async (invited: string) => {
        const made = await f.call(
          by,
          "/workspace/invitations",
          "POST",
          { email: email(invited), role: "admin" },
          undefined,
          access,
        );
        assert.equal(made.status, 201);
        return made.data.token as string;
      };
      return { id, inviteAs };
    };
    // Clears the cancelled mark, to test the check at use on its own.
    const reopen = (workspace: string) =>
      f.pool.query(
        "UPDATE lux_workspace_invitations SET revoked_at=NULL WHERE owner=$1",
        [workspace],
      );
    const webhook = async (type: string, data: Record<string, unknown>) => {
      const body = JSON.stringify({ type, data });
      const id = randomUUID();
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = createHmac("sha256", Buffer.alloc(32, 3))
        .update(`${id}.${timestamp}.${body}`)
        .digest("base64");
      const response = await clerkWebhook(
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
      assert.equal(response.status, 200);
    };

    await t.test("removing an administrator", async () => {
      const { workspace, bob, change } = await company();
      const [first, second, kept, viaService] = Array.from(
        { length: 4 },
        person,
      ) as [string, string, string, string];
      const firstToken = await invite(bob, workspace, first);
      const secondToken = await invite(bob, workspace, second, "viewer");
      const keptToken = await invite(alice, workspace, kept, "viewer");
      const ci = await service(bob, workspace);
      const serviceToken = await ci.inviteAs(viaService);
      assert.equal((await change("DELETE")).status, 200);
      await refused(first, firstToken);
      await refused(second, secondToken);
      await refused(viaService, serviceToken);
      const open = await details(workspace);
      assert.deepEqual(
        open.invitations.map((i: { email: string }) => i.email),
        [email(kept)],
      );
      const audited = await f.pool.query(
        "SELECT resources FROM lux_workspace_audit WHERE owner=$1 AND action='DELETE /workspace/members/{id}'",
        [workspace],
      );
      assert.deepEqual(
        audited.rows[0].resources.map((r: { kind: string }) => r.kind).sort(),
        ["service-token", ...Array(3).fill("workspace-invitation")],
      );

      // Without the cancellation, the check at use still refuses all three.
      await reopen(workspace);
      await refused(first, firstToken);
      await refused(second, secondToken);
      await refused(viaService, serviceToken);
      assert.equal((await details(workspace)).invitations.length, 1);
      assert.equal((await accept(kept, keptToken)).status, 200);

      // The service account belongs to the company.
      const later = person();
      const other = await service(alice, workspace, ci.id);
      assert.equal(
        (await accept(later, await other.inviteAs(later))).status,
        200,
      );
    });

    await t.test("an invitation already used keeps its answer", async () => {
      const { workspace, bob, change } = await company();
      const carol = person();
      const token = await invite(bob, workspace, carol, "viewer");
      assert.equal((await accept(carol, token)).status, 200);
      assert.equal((await change("DELETE")).status, 200);
      const preview = await f.call(
        carol,
        "/workspace/invitations/preview",
        "POST",
        { token },
      );
      assert.equal(preview.data.status, "joined");
      assert.equal((await accept(carol, token)).data.joined, true);
      assert.equal((await details(workspace)).members.length, 2);
    });

    await t.test("changing an administrator's role", async () => {
      const { workspace, bob, change } = await company();
      const carol = person();
      const token = await invite(bob, workspace, carol, "viewer");
      assert.equal((await change("PATCH", { role: "admin" })).status, 200);
      assert.equal((await details(workspace)).invitations.length, 1);
      assert.equal((await change("PATCH", { role: "operator" })).status, 200);
      await refused(carol, token);
      await reopen(workspace);
      await refused(carol, token);
      // Getting the role back does not bring old invitations back.
      await change("PATCH", { role: "admin" });
      const another = await invite(bob, workspace, carol, "viewer");
      await change("PATCH", { role: "operator" });
      await change("PATCH", { role: "admin" });
      await refused(carol, another);
    });

    await t.test("a removal at the same moment", async () => {
      const { workspace, bob } = await company();
      const carol = person();
      const token = await invite(bob, workspace, carol);
      const client = await f.pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(
          "SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
          [workspace],
        );
        await client.query(
          "UPDATE lux_workspace_members SET revoked_at=now() WHERE owner=$1 AND actor=$2",
          [workspace, `clerk:${bob}`],
        );
        const waiting = accept(carol, token);
        const deadline = Date.now() + 8000;
        for (;;) {
          const { rows } = await f.pool.query(
            "SELECT count(*)::int AS n FROM pg_locks WHERE locktype='advisory' AND NOT granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())",
          );
          if (rows[0].n) break;
          assert(Date.now() < deadline, "Joining never waited for the lock.");
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        await client.query("COMMIT");
        assert.equal((await waiting).status, 404);
      } finally {
        client.release();
      }
    });

    await t.test("a service account loses the right to invite", async () => {
      const { workspace, bob } = await company();
      const [carol, dave] = [person(), person()];
      const demoted = await service(bob, workspace);
      const demotedToken = await demoted.inviteAs(carol);
      const revoked = await service(bob, workspace);
      const revokedToken = await revoked.inviteAs(dave);
      const path = "/workspace/service-accounts";
      await f.call(
        alice,
        `${path}/${demoted.id}`,
        "PATCH",
        { name: "CI", role: "viewer" },
        workspace,
      );
      await f.call(
        alice,
        `${path}/${revoked.id}`,
        "DELETE",
        undefined,
        workspace,
      );
      await refused(carol, demotedToken);
      await refused(dave, revokedToken);
      await reopen(workspace);
      await refused(carol, demotedToken);
      await refused(dave, revokedToken);
    });

    await t.test("a blocked or deleted account", async () => {
      const { workspace, bob } = await company();
      const [carol, dave] = [person(), person()];
      const token = await invite(bob, workspace, carol);
      // Blocked before Clerk's message arrives.
      blockedAccounts.add(bob);
      const early = await accept(carol, token);
      assert.deepEqual([early.status, early.data.error], [404, ended]);
      await webhook("user.updated", { id: bob, banned: false, locked: true });
      assert.equal((await details(workspace)).invitations.length, 1);
      await webhook("user.updated", { id: bob, banned: true, locked: false });
      blockedAccounts.delete(bob);
      await refused(carol, token);
      const deletedToken = await invite(bob, workspace, dave);
      deletedAccounts.add(bob);
      await webhook("user.deleted", { id: bob, deleted: true });
      await refused(dave, deletedToken);
    });

    await t.test(
      "company and queue invitations follow the workspace",
      async () => {
        const { workspace, bob } = await company();
        const queue = new PostgresStore(workspace, f.pool);
        const make = async (user: string) => {
          const made = await createFindingTeamInvite(
            queue,
            bob,
            { email: email(user) },
            "https://lux.example.test",
          );
          return new URL(made.inviteUrl).searchParams.get("token")!;
        };
        const join = (user: string, token: string) =>
          acceptFindingTeamInvite(
            new PostgresStore(`clerk:${user}`, f.pool),
            user,
            email(user),
            { token },
          );
        const member = person();
        const guest = person();
        const used = await make(member);
        await join(member, used);
        const open = await make(guest);
        const companyLink = await invite(bob, workspace, guest, "viewer");
        await f.pool.query(
          "UPDATE lux_workspaces SET deleted_at=now() WHERE owner=$1",
          [workspace],
        );
        await refused(guest, companyLink);
        await assert.rejects(join(guest, open), {
          message: ended,
          status: 404,
        });
        await assert.rejects(join(member, used), {
          message: ended,
          status: 404,
        });
        assert.equal(
          (
            await f.pool.query(
              "SELECT 1 FROM lux_finding_team_members WHERE owner=$1 AND user_id=$2",
              [workspace, guest],
            )
          ).rowCount,
          0,
        );
      },
    );

    await t.test("findings queue invitations", async () => {
      const queue = new PostgresStore(`clerk:${alice}`, f.pool);
      const make = async (by: string, invited: string, role = "member") =>
        new URL(
          (
            await createFindingTeamInvite(
              queue,
              by,
              { email: email(invited), role },
              "https://lux.example.test",
            )
          ).inviteUrl,
        ).searchParams.get("token")!;
      const use = (invited: string, token: string) =>
        acceptFindingTeamInvite(
          new PostgresStore(`clerk:${invited}`, f.pool),
          invited,
          email(invited),
          { token },
        );
      const refusedQueue = (invited: string, token: string) =>
        assert.rejects(use(invited, token), { message: ended, status: 404 });
      const reopenQueue = () =>
        f.pool.query(
          "UPDATE lux_finding_team_invites SET cancelled_at=NULL WHERE owner=$1",
          [queue.owner],
        );
      const [bob, carol, dave, erin] = Array.from({ length: 4 }, person) as [
        string,
        string,
        string,
        string,
      ];
      await use(bob, await make(alice, bob, "admin"));
      const carolToken = await make(bob, carol);
      const daveToken = await make(alice, dave);
      await removeFindingTeamMember(queue, bob, alice);
      await refusedQueue(carol, carolToken);
      await reopenQueue();
      await refusedQueue(carol, carolToken);
      assert.deepEqual(
        (await findingTeam(queue)).invitations.map((i) => i.email),
        [email(dave)],
      );
      await use(dave, daveToken);

      // Joining again as a member ends an administrator's invitations.
      await use(bob, await make(alice, bob, "admin"));
      const erinToken = await make(bob, erin);
      await f.pool.query(
        "UPDATE lux_finding_team_members SET email='old@example.test' WHERE user_id=$1",
        [bob],
      );
      await use(bob, await make(alice, bob));
      // Cancelled, so becoming an administrator again does not bring it back.
      await f.pool.query(
        "UPDATE lux_finding_team_members SET role='admin' WHERE user_id=$1",
        [bob],
      );
      await refusedQueue(erin, erinToken);

      const frank = person();
      const frankToken = await make(alice, frank);
      blockedAccounts.add(alice);
      await refusedQueue(frank, frankToken);
      blockedAccounts.delete(alice);
      await use(frank, frankToken);
    });

    await t.test("a self-hosted server", async () => {
      Object.assign(process.env, {
        LUX_IDENTITY: "local",
        LUX_OWNER_EMAIL: "owner@example.test",
        LUX_OWNER_PASSWORD: "a long enough password",
      });
      try {
        const { createAccountFromInvitation, pendingInvitation, removePerson } =
          await import("../src/local-accounts.ts");
        const bob = randomUUID();
        await f.pool.query(
          "INSERT INTO lux_local_people(id,email,sign_in_revision) VALUES($1,'bob@example.test',$2)",
          [bob, randomUUID()],
        );
        const workspace = `workspace:${randomUUID()}`;
        await f.pool.query(
          "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Acme','local:owner')",
          [workspace],
        );
        await f.pool.query(
          "INSERT INTO lux_workspace_members(id,owner,actor,email,role) VALUES($1,$2,'local:owner','owner@example.test','admin'),($3,$2,$4,'bob@example.test','admin')",
          [randomUUID(), workspace, randomUUID(), `local:${bob}`],
        );
        await f.pool.query(
          "INSERT INTO lux_finding_team_members(owner,user_id,email,role) VALUES('local:owner',$1,'bob@example.test','admin')",
          [bob],
        );
        const link = async (by: string) => {
          const token = randomBytes(32).toString("base64url");
          await f.pool.query(
            "INSERT INTO lux_workspace_invitations(id,owner,email,token_hash,created_by,expires_at,role) VALUES($1,$2,$3,$4,$5,now()+interval '7 days','admin')",
            [
              randomUUID(),
              workspace,
              `${randomUUID()}@example.test`,
              digest(token),
              by,
            ],
          );
          return token;
        };
        const queueLink = async (queue: string, by: string) => {
          const made = await createFindingTeamInvite(
            new PostgresStore(queue, f.pool),
            by,
            { email: `${randomUUID()}@example.test` },
            "https://lux.example.test",
          );
          return new URL(made.inviteUrl).searchParams.get("token")!;
        };
        const company = await link(`local:${bob}`);
        const kept = await link("local:owner");
        const queue = await queueLink("local:owner", bob);
        const own = await queueLink(`local:${bob}`, bob);
        const pending = async () => [
          Boolean(await pendingInvitation("workspaceInvite", company)),
          Boolean(await pendingInvitation("findingInvite", queue)),
          Boolean(await pendingInvitation("findingInvite", own)),
          Boolean(await pendingInvitation("workspaceInvite", kept)),
        ];
        assert.deepEqual(await pending(), [true, true, true, true]);
        await removePerson(bob);
        assert.deepEqual(await pending(), [false, false, false, true]);
        const cancelled = await f.pool.query(
          "SELECT count(*)::int AS n FROM lux_finding_team_invites WHERE created_by=$1 AND cancelled_at IS NOT NULL",
          [bob],
        );
        assert.equal(cancelled.rows[0].n, 2);

        // The account check works without the other two.
        await reopen(workspace);
        await f.pool.query(
          "UPDATE lux_finding_team_invites SET cancelled_at=NULL WHERE created_by=$1",
          [bob],
        );
        await f.pool.query(
          "UPDATE lux_workspace_members SET revoked_at=NULL WHERE owner=$1",
          [workspace],
        );
        assert.deepEqual(await pending(), [false, false, false, true]);
        await assert.rejects(
          createAccountFromInvitation(
            "workspaceInvite",
            company,
            "another long password",
          ),
          { message: ended },
        );
        const shared = await queueLink(workspace, "owner");
        assert.ok(await pendingInvitation("findingInvite", shared));
        await f.pool.query(
          "UPDATE lux_workspaces SET deleted_at=now() WHERE owner=$1",
          [workspace],
        );
        assert.ok(!(await pendingInvitation("workspaceInvite", kept)));
        assert.ok(!(await pendingInvitation("findingInvite", shared)));
        await assert.rejects(
          createAccountFromInvitation(
            "findingInvite",
            shared,
            "another long password",
          ),
          { message: ended },
        );
      } finally {
        delete process.env.LUX_IDENTITY;
      }
    });
  },
);
