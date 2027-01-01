// Failures: a check's result waits for one answer from Linear after another; the
// issue moves before Lux recorded it, so Linear's own update counts as a change;
// a move that Linear refuses hides the comment, or its failure is lost; a
// connection without write access, or a bug without an issue, reaches Linear.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pageFixture, person } from "./page-fixture.ts";
import { reportFixCheckToLinear } from "../src/linear-sync.ts";
import { PostgresStore } from "../src/postgres.ts";
import { seal } from "../src/secrets.ts";
import { workTogether } from "./work-together.ts";

test("a check's result moves and comments on the issue together", async (t) => {
  const f = await pageFixture();
  const owner = person();
  const store = new PostgresStore(owner, f.pool);
  const answers = workTogether();
  const asked: string[] = [];
  const comments: string[] = [];
  let state = { name: "In Review", type: "started" },
    refuseMove = false;
  const saved = async () =>
    (
      await f.pool.query(
        "SELECT issue_state_type AS type FROM lux_linear_links WHERE owner=$1",
        [owner],
      )
    ).rows[0]?.type;
  t.mock.method(
    globalThis,
    "fetch",
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      assert.equal(request.url, "https://api.linear.app/graphql");
      const { query, variables } = await request.json();
      const kind = /issueUpdate|commentCreate/.exec(query)?.[0] ?? "read";
      asked.push(kind);
      if (kind === "read")
        return Response.json({
          data: {
            issue: {
              state,
              team: {
                states: {
                  nodes: [
                    {
                      id: "done",
                      name: "Done",
                      type: "completed",
                      position: 2,
                    },
                    {
                      id: "doing",
                      name: "Doing",
                      type: "started",
                      position: 1,
                    },
                  ],
                },
              },
            },
          },
        });
      const before = await saved();
      await answers.work();
      if (kind === "issueUpdate") {
        assert.equal(
          before,
          variables.stateId === "done" ? "completed" : "started",
        );
        if (refuseMove) return new Response("{}", { status: 503 });
      } else comments.push(variables.body);
      return Response.json({ data: { [kind]: { success: true } } });
    },
  );

  const connect = (owner: string, scope = "read,write") =>
    f.pool.query(
      `INSERT INTO lux_linear_connections(owner,workspace_id,workspace_name,access_box,refresh_box,expires_at,scope)
       VALUES($1,'acme','Acme',$2,$3,now()+interval '1 day',$4)`,
      [
        owner,
        seal(owner, `${owner}:linear:access`),
        seal("refresh", `${owner}:linear:refresh`),
        scope,
      ],
    );

  const runId = randomUUID();
  const report = (findingId: string, passed: boolean) =>
    reportFixCheckToLinear(store, findingId, {
      state: passed ? "passed" : "still_broken",
      runId,
      checkedAt: new Date().toISOString(),
    });
  try {
    const finding = () =>
      f.save(
        "finding",
        { projectId: randomUUID(), status: "confirmed", title: "Broken cart" },
        owner,
      );
    const id = await finding(),
      unlinked = await finding();
    await connect(owner, "read");
    await f.pool.query(
      `INSERT INTO lux_linear_links(owner,finding_id,issue_id,issue_identifier,issue_url,issue_state_name,issue_state_type)
       VALUES($1,$2,'issue','SHOP-1','https://linear.app/acme/issue/SHOP-1','In Review','started')`,
      [owner, id],
    );
    await report(id, true);
    await f.pool.query(
      "UPDATE lux_linear_connections SET scope='read write' WHERE owner=$1",
      [owner],
    );
    await report(unlinked, true);
    assert.deepEqual(asked, []);

    // Nothing is asked before Lux knows its own address.
    const origin = process.env.APP_ORIGIN;
    process.env.APP_ORIGIN = "not an address";
    await assert.rejects(report(id, true));
    if (origin === undefined) delete process.env.APP_ORIGIN;
    else process.env.APP_ORIGIN = origin;
    assert.deepEqual(asked, []);

    answers.expect(2);
    await report(id, true);
    assert.equal(answers.most, 2);
    assert.deepEqual(asked.toSorted(), [
      "commentCreate",
      "issueUpdate",
      "read",
    ]);
    assert.match(comments[0]!, /bug is gone.*\/#?runs?\//);
    assert.equal(await saved(), "completed");

    // It is done already, so only the comment goes out.
    asked.length = 0;
    state = { name: "Done", type: "completed" };
    await report(id, true);
    assert.deepEqual(asked, ["read", "commentCreate"]);

    asked.length = 0;
    refuseMove = true;
    await assert.rejects(report(id, false), { status: 502 });
    assert.match(comments.at(-1)!, /still there/);
    assert.equal(asked.length, 3);
  } finally {
    await f.close();
  }
});
