// Failures: a search, a check or a link shows a private issue of a Linear team
// the project has left; a viewer, an agent or an outsider reaches that team; a
// refused request tells an issue that exists from one that doesn't.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { installLinearFixture } from "./linear-fixture.ts";

test(
  "a Linear team the project has left opens only for its unconfirmed issue",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const f = await enterpriseFixture("issue-left-team");
    t.after(() => f.close());
    process.env.LUX_RUNTIME = "local";
    const admin = "user_owner",
      operator = "user_operator",
      viewer = "user_viewer",
      outsider = "user_outsider";
    const owner = (
      await f.call(admin, "/workspaces", "POST", { name: "Fieldwork" })
    ).data.owner;
    assert(owner);
    const call = (path: string, method = "GET", body?: unknown, who = admin) =>
      f.call(who, path, method, body, owner);
    for (const [who, role] of [
      [operator, "operator"],
      [viewer, "viewer"],
    ] as const) {
      const invite = await call("/workspace/invitations", "POST", {
        email: who + "@example.test",
        role,
      });
      const { token } = invite.data;
      assert.equal(
        (await call("/workspace/invitations/accept", "POST", { token }, who))
          .status,
        200,
      );
    }
    const linear = await installLinearFixture({ owner, pool: f.pool });
    t.after(linear.restore);
    Object.assign(linear.otherTeam, { private: true });
    const insert = async (kind: string, data: Record<string, unknown>) => {
      const id = randomUUID();
      await f.pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4)",
        [owner, kind, id, { id, ...data }],
      );
      return id;
    };
    const project = await insert("project", { name: "Checkout" });
    const finding = () =>
      insert("finding", {
        projectId: project,
        status: "confirmed",
        severity: "high",
        title: "Checkout",
        runId: randomUUID(),
        createdAt: new Date().toISOString(),
      });
    const base = `/projects/${project}/issue`;
    let revision: string | null = null;
    const choose = async (team: { id: string }) => {
      const { data } = await call(
        "/issue-tracking/destinations?tracker=linear",
      );
      const { destination, connection } = data.find(
        (option: { destination: string }) => option.destination === team.id,
      );
      const saved = await call(base + "-tracking", "PUT", {
        revision,
        tracker: "linear",
        destination,
        connection,
        mode: "manual",
      });
      assert.equal(saved.status, 200, JSON.stringify(saved.data));
      revision = saved.data.revision;
    };
    const file = async (findingId: string, who: string, more = {}) => {
      const { preview } = (await call(base + "-preview", "POST", { findingId }))
        .data;
      return call(base, "POST", { findingId, preview, ...more }, who);
    };
    const pend = async () => {
      const id = await finding();
      linear.loseNextResponse();
      assert.equal((await file(id, admin)).status, 409);
      return id;
    };

    // The project files in one team, then moves to another.
    const left = linear.otherTeam,
      secret = linear.privateIssue;
    await choose(left);
    const linked = await finding();
    assert.equal((await file(linked, admin)).status, 200);
    const unconfirmed = [await pend(), await pend(), await pend()];
    await choose(linear.team);
    const fresh = await finding();
    const sent = linear.created.length;

    await t.test("no search reaches the old team", async () => {
      for (const id of [linked, fresh, ...unconfirmed])
        for (const who of [admin, operator, viewer]) {
          const found = await call(
            `/findings/${id}/linear/search`,
            "POST",
            { query: "Checkout" },
            who,
          );
          if (who === viewer) {
            assert.equal(found.status, 403);
            continue;
          }
          assert.equal(found.status, 200, JSON.stringify(found.data));
          assert.deepEqual(
            found.data.map((issue: { id: string }) => issue.id),
            [linear.existing.id],
          );
        }
    });

    const same = async (
      status: number,
      send: (issueId: string) => ReturnType<typeof call>,
    ) => {
      const real = await send(secret.id),
        unknown = await send(randomUUID());
      assert.equal(real.status, status, JSON.stringify(real.data));
      assert.deepEqual(
        { status: unknown.status, data: unknown.data },
        { status: real.status, data: real.data },
      );
      assert.doesNotMatch(JSON.stringify(real.data), /PROD-7|planning/);
    };
    await t.test(
      "a refusal is the same whether or not the issue exists",
      async () => {
        const access = {
          owner: "clerk:" + admin,
          id: randomUUID(),
          scopes: ["read", "write", "credentials"],
          kind: "token" as const,
        };
        await f.pool.query(
          "INSERT INTO lux_customer_tokens(id,owner,name,scopes,token_hash,expires_at) VALUES($1,$2,'Codex',$3,$1::uuid::text,now()+interval '1 day')",
          [access.id, access.owner, access.scopes],
        );
        for (const who of [admin, operator]) {
          await same(409, (issueId) => file(linked, who, { issueId }));
          await same(403, (issueId) => file(fresh, who, { issueId }));
          // The older route, which a project with a saved tracker has left.
          for (const id of [linked, fresh, unconfirmed[0]!])
            await same(409, (issueId) =>
              call(`/findings/${id}/linear`, "POST", { issueId }, who),
            );
        }
        for (const id of [linked, fresh, unconfirmed[0]!]) {
          await same(403, (issueId) => file(id, viewer, { issueId }));
          await same(403, (issueId) => file(id, outsider, { issueId }));
          const path = `/findings/${id}/linear`;
          await same(403, async (issueId) => {
            const { preview } = (
              await call(base + "-preview", "POST", { findingId: id })
            ).data;
            return f.call(
              admin,
              base,
              "POST",
              { findingId: id, preview, issueId },
              owner,
              access,
            );
          });
          const search = await f.call(
            admin,
            path + "/search",
            "POST",
            { query: "Checkout" },
            owner,
            access,
          );
          assert.doesNotMatch(JSON.stringify(search.data), /PROD-7|planning/);
        }
        const check = await file(unconfirmed[0]!, viewer);
        assert.equal(check.status, 403);
      },
    );
    await t.test(
      "people who may file can check, or link the issue they name",
      async () => {
        for (const [index, who] of [admin, operator].entries()) {
          const result = await file(unconfirmed[index]!, who);
          assert.equal(result.status, 200, JSON.stringify(result.data));
          assert.equal(result.data.id, linear.created[index + 1]!.id);
        }
        const issueId = linear.created[3]!.id;
        const named = await file(unconfirmed[2]!, operator, { issueId });
        assert.equal(named.status, 200, JSON.stringify(named.data));
        assert.equal(named.data.id, issueId);
        // Linked now, so the old team is closed again.
        await same(409, (other) =>
          file(unconfirmed[2]!, admin, { issueId: other }),
        );
        assert.equal(linear.created.length, sent);
      },
    );
  },
);
