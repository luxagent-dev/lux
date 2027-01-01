// Failures: a minute's work files one issue, so a backlog takes hours; a slow
// tracker for one customer holds up the others; one customer's issues are filed
// together or out of order; an issue is filed twice; one refused issue stops the
// rest; more are filed than allowed, or one begins after the deadline.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pageFixture, person } from "./page-fixture.ts";
import { deliverProjectIssues } from "../src/issue-dispatch.ts";
import { seal } from "../src/secrets.ts";
import { workTogether } from "./work-together.ts";

test("automatic issues of several customers are filed together", async (t) => {
  const f = await pageFixture();
  t.mock.method(console, "warn", () => {});
  const team = randomUUID();
  const answers = workTogether();
  const busy = new Map<string, number>();
  const created: { owner: string; title: string }[] = [];
  let mostEach = 0,
    refused = "";
  t.mock.method(
    globalThis,
    "fetch",
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      assert.equal(request.url, "https://api.linear.app/graphql");
      const owner = request.headers.get("authorization")!.slice(7);
      const { query, variables } = await request.json();
      if (query.includes("teams("))
        return Response.json({
          data: {
            teams: {
              nodes: [{ id: team, name: "Shop", key: "SHOP", private: true }],
            },
          },
        });
      if (query.includes("issues("))
        return Response.json({ data: { issues: { nodes: [] } } });
      assert.match(query, /issueCreate/);
      busy.set(owner, (busy.get(owner) ?? 0) + 1);
      mostEach = Math.max(mostEach, busy.get(owner)!);
      await answers.work();
      busy.set(owner, busy.get(owner)! - 1);
      if (owner === refused) return new Response("{}", { status: 503 });
      created.push({ owner, title: variables.input.title });
      const identifier = `SHOP-${created.length}`;
      return Response.json({
        data: {
          issueCreate: {
            success: true,
            issue: {
              id: randomUUID(),
              identifier,
              title: variables.input.title,
              url: `https://linear.app/acme/issue/${identifier}`,
            },
          },
        },
      });
    },
  );
  const customer = async () => {
    const owner = person();
    await f.pool.query(
      `INSERT INTO lux_linear_connections(owner,workspace_id,workspace_name,access_box,refresh_box,expires_at)
       VALUES($1,'acme','Acme',$2,$2,now()+interval '1 day')`,
      [owner, seal(owner, `${owner}:linear:access`)],
    );
    const project = await f.save("project", { name: "Shop" }, owner);
    await f.pool.query(
      `INSERT INTO lux_issue_routes(owner,project_id,actor,tracker,destination,label,connection,mode)
       SELECT $1,$2,$1,'linear',$3,'Shop',routing_id::text,'all' FROM lux_linear_connections WHERE owner=$1`,
      [owner, project, team],
    );
    return {
      owner,
      // A confirmed bug waits for its issue as soon as it is saved.
      find: async (minutesAgo: number) => {
        const id = await f.save(
          "finding",
          {
            projectId: project,
            status: "confirmed",
            severity: "high",
            title: "Broken cart",
          },
          owner,
        );
        const { rowCount } = await f.pool.query(
          "UPDATE lux_issue_deliveries SET due=now()-$2*interval '1 minute' WHERE finding_id=$1",
          [id, minutesAgo],
        );
        assert.equal(rowCount, 1);
        return id;
      },
    };
  };
  const states = async () =>
    Object.fromEntries(
      (
        await f.pool.query("SELECT finding_id,state FROM lux_issue_deliveries")
      ).rows.map(({ finding_id, state }) => [finding_id, state]),
    );
  const deliver = (limit = 10) =>
    deliverProjectIssues(limit, f.pool, Date.now() + 20000);
  try {
    const all: Awaited<ReturnType<typeof customer>>[] = [];
    for (let index = 0; index < 5; index++) all.push(await customer());
    const mine = [];
    for (const minutes of [30, 29, 28]) mine.push(await all[0]!.find(minutes));
    for (const one of all.slice(1)) await one.find(5);
    assert.equal(await deliverProjectIssues(10, f.pool, Date.now() - 1), 0);
    assert.equal(created.length, 0);

    refused = all[2]!.owner;
    answers.expect(3);
    assert.equal(await deliver(), 7);
    assert.equal(answers.most, 3);
    assert.equal(mostEach, 1);
    assert.equal(created.length, 6);
    const titles = created
      .filter(({ owner }) => owner === all[0]!.owner)
      .map(({ title }) => title);
    const codes = await f.pool.query(
      "SELECT 'Lux finding '||(data->>'code') AS title FROM lux_records WHERE id=ANY($1::uuid[]) ORDER BY array_position($1::uuid[],id)",
      [mine],
    );
    assert.deepEqual(
      titles,
      codes.rows.map(({ title }) => title),
      "The oldest goes first.",
    );
    const after = Object.values(await states()).sort();
    assert.deepEqual(after, ["failed", ...Array(6).fill("linked")]);
    assert.equal(await deliver(), 0);

    // Two workers share the work, and no finding gets two issues.
    refused = "";
    created.length = 0;
    for (const one of all) await one.find(4);
    const counts = await Promise.all([deliver(), deliver()]);
    assert.equal(counts[0] + counts[1], 5);
    assert.equal(created.length, 5);
    assert.equal(new Set(created.map(({ owner }) => owner)).size, 5);

    for (const one of all) await one.find(3);
    assert.equal(await deliver(2), 2);
    assert.equal(created.length, 7);
  } finally {
    await f.close();
  }
});
