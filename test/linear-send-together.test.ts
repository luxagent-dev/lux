// Failures: each question to Linear before an issue is sent waits for the one
// before; an issue is sent when a team is gone, is public, or the search for an
// earlier one failed; the search's failure hides that the team is gone; an older
// address wins over the current one; an issue from another team, or a deleted
// one, is linked; an issue is sent twice.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pageFixture } from "./page-fixture.ts";
import { createLinearIssue, findSentLinearIssue } from "../src/linear.ts";
import { seal } from "../src/secrets.ts";
import { workTogether } from "./work-together.ts";

test("Linear answers every question before a send at once", async (t) => {
  const f = await pageFixture();
  const team = randomUUID(),
    elsewhere = randomUUID();
  const answers = workTogether();
  const asked: string[] = [];
  let teams = [{ id: team, name: "Shop", key: "SHOP", private: true }],
    searchStatus = 200,
    sent: (kind: "old" | "current") => object[] = () => [];
  t.mock.method(
    globalThis,
    "fetch",
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      assert.equal(request.url, "https://api.linear.app/graphql");
      const { query, variables } = await request.json();
      if (query.includes("issueCreate")) {
        assert.equal(answers.open, 0, "Something was still being asked.");
        asked.push("create");
        return Response.json({
          data: {
            issueCreate: { success: true, issue: issue("SHOP-1") },
          },
        });
      }
      await answers.work();
      if (query.includes("teams(")) {
        asked.push("teams");
        return Response.json({ data: { teams: { nodes: teams } } });
      }
      assert.deepEqual(variables.filter.team, { id: { eq: team } });
      const kind = variables.filter.description.contains.includes("/#finding/")
        ? "old"
        : "current";
      asked.push(kind);
      return Response.json(
        { data: { issues: { nodes: sent(kind) } } },
        { status: searchStatus },
      );
    },
  );
  const created = () => asked.includes("create");
  const issue = (identifier: string, more = {}) => ({
    id: randomUUID(),
    identifier,
    title: "Broken cart",
    url: `https://linear.app/acme/issue/${identifier}`,
    team: { id: team },
    ...more,
  });
  try {
    await f.pool.query(
      `INSERT INTO lux_linear_connections(owner,workspace_id,workspace_name,access_box,refresh_box,expires_at)
       VALUES($1,'acme','Acme',$2,$2,now()+interval '1 day')`,
      [f.workspace, seal("token", `${f.workspace}:linear:access`)],
    );
    const projectId = await f.save("project", { name: "Shop" });
    let codes = 0;
    const finding = () =>
      f.save("finding", {
        projectId,
        code: `BUG-${++codes}`,
        status: "confirmed",
        severity: "high",
        title: "Broken cart",
        surface: "https://shop.example.com",
        expected: "$1",
        actual: "$2",
        steps: ["Open the cart"],
      });
    const create = (id: string) =>
      createLinearIssue(f.store, id, { teamId: team });
    const links = async (id: string) =>
      (
        await f.pool.query(
          "SELECT issue_identifier AS key FROM lux_linear_links WHERE finding_id=$1",
          [id],
        )
      ).rows.map(({ key }) => key);
    answers.expect(3);
    const first = await finding();
    assert.equal((await create(first))?.identifier, "SHOP-1");
    assert.equal(answers.most, 3);
    assert.deepEqual(asked.toSorted(), ["create", "current", "old", "teams"]);
    assert.equal(asked.at(-1), "create");
    asked.length = 0;
    assert.equal((await create(first))?.identifier, "SHOP-1");
    assert.deepEqual(asked, []);

    // Both addresses are found. The current one counts.
    sent = (kind) => [issue(kind === "old" ? "SHOP-20" : "SHOP-21")];
    const both = await finding();
    assert.equal((await create(both))?.identifier, "SHOP-21");
    sent = (kind) => (kind === "old" ? [issue("SHOP-22")] : []);
    const old = await finding();
    assert.equal((await create(old))?.identifier, "SHOP-22");
    assert(!created());
    sent = () => [
      issue("SHOP-23", { trashed: true }),
      issue("SHOP-24", { team: { id: elsewhere } }),
    ];
    assert.equal((await create(await finding()))?.identifier, "SHOP-1");

    asked.length = 0;
    sent = () => [];
    const waiting = await finding();
    searchStatus = 503;
    await assert.rejects(create(waiting), { status: 502 });
    teams = [];
    await assert.rejects(create(waiting), {
      status: 409,
      message: "This Linear team is no longer available. Choose another team.",
    });
    searchStatus = 200;
    await assert.rejects(create(waiting), { status: 409 });
    assert(!created());
    assert.deepEqual(await links(waiting), []);

    // An unconfirmed request is looked for, and nothing new is sent.
    teams = [{ id: team, name: "Shop", key: "SHOP", private: false }];
    await f.pool.query(
      `INSERT INTO lux_linear_creations(owner,finding_id,workspace_id,team_id,state)
       VALUES($1,$2,'acme',$3,'uncertain')`,
      [f.workspace, waiting, team],
    );
    answers.expect(3);
    assert.equal(await findSentLinearIssue(f.store, waiting), null);
    assert.equal(answers.most, 3);
    const payload = {
      revision: randomUUID(),
      title: "Lux finding",
      body: "Severity: high",
      sourceUrl: "https://lux.test",
      validate: async () => {},
    };
    await assert.rejects(findSentLinearIssue(f.store, waiting, payload), {
      status: 409,
      message: "This Linear team is no longer available. Choose another team.",
    });
    sent = (kind) => (kind === "current" ? [issue("SHOP-30")] : []);
    const found = await findSentLinearIssue(f.store, waiting);
    assert.equal((await found!())?.identifier, "SHOP-30");
    assert(!created());
  } finally {
    await f.close();
  }
});
