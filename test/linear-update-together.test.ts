// Failures: an update from Linear is applied to one account after another, so a
// slow answer runs into Linear's five seconds; bugs of one account on the same
// issue each read it again; an account gets another account's answer, or a bug
// gets the state of its original's issue; one
// account's failure stops the others; a bug keeps the old state.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pageFixture, person } from "./page-fixture.ts";
import { receiveLinearWebhook } from "../src/linear-sync.ts";
import { seal } from "../src/secrets.ts";
import { workTogether } from "./work-together.ts";

test("one read per account applies a Linear issue update", async (t) => {
  const f = await pageFixture();
  t.mock.method(console, "error", () => {});
  const issueId = randomUUID(),
    rootIssue = randomUUID();
  const answers = workTogether();
  const reads: string[] = [];
  let failing = "",
    state = { name: "In Review", type: "started" };
  t.mock.method(
    globalThis,
    "fetch",
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      assert.equal(request.url, "https://api.linear.app/graphql");
      const owner = request.headers.get("authorization")!.slice(7);
      const { variables } = await request.json();
      assert([issueId, rootIssue].includes(variables.id));
      reads.push(owner);
      await answers.work();
      if (owner === failing) return new Response("{}", { status: 503 });
      return Response.json({
        data: {
          issue: {
            state:
              variables.id === issueId
                ? state
                : { name: "Canceled", type: "canceled" },
          },
        },
      });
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

  const link = async (owner: string, issue = issueId) => {
    const id = await f.save(
      "finding",
      { projectId: randomUUID(), status: "confirmed", title: "Broken cart" },
      owner,
    );
    await f.pool.query(
      `INSERT INTO lux_linear_links(owner,finding_id,issue_id,issue_identifier,issue_url,issue_state_name,issue_state_type)
       VALUES($1,$2,$3,'SHOP-1','https://linear.app/acme/issue/SHOP-1','Todo','unstarted')`,
      [owner, id, issue],
    );
    return id;
  };
  const states = async () =>
    (
      await f.pool.query(
        "SELECT owner,issue_state_name AS name FROM lux_linear_links ORDER BY created_at",
      )
    ).rows;
  const update = (data = {}) =>
    receiveLinearWebhook({
      type: "Issue",
      action: "update",
      organizationId: "acme",
      webhookTimestamp: Date.now(),
      data: { id: issueId },
      ...data,
    });
  try {
    const owners = [person(), person(), person()];
    for (const owner of owners) await connect(owner);
    const shared = [await link(owners[0]!), await link(owners[0]!)];
    await link(owners[1]!);
    const grouped = await link(owners[2]!);
    const other = await link(owners[2]!);
    answers.expect(3);
    assert.equal(await update(), 5);
    assert.equal(answers.most, 3);
    assert.deepEqual(reads.toSorted(), owners.toSorted());
    assert((await states()).every(({ name }) => name === "In Review"));

    // The next update reads the issue again.
    reads.length = 0;
    state = { name: "Done", type: "completed" };
    failing = owners[1]!;
    assert.equal(await update(), 5);
    assert.equal(reads.length, 3);
    for (const { owner, name } of await states())
      assert.equal(name, owner === failing ? "In Review" : "Done");
    const marked = async (id: string) =>
      (
        await f.pool.query(
          "SELECT data->'fixRequest'->>'requestedBy' AS by FROM lux_records WHERE id=$1",
          [id],
        )
      ).rows[0].by;
    assert.equal(await marked(shared[0]!), "linear");

    // A duplicate follows the issue of its original, which is another one.
    failing = "";
    state = { name: "Todo", type: "unstarted" };
    const original = await link(owners[2]!, rootIssue);
    await f.pool.query(
      "UPDATE lux_records SET data=data||jsonb_build_object('duplicateOf',$2::text) WHERE id=$1",
      [grouped, original],
    );
    assert.equal(await update(), 5);
    const names = await f.pool.query(
      "SELECT finding_id AS id,issue_state_name AS name FROM lux_linear_links WHERE owner=$1",
      [owners[2]],
    );
    assert.deepEqual(
      Object.fromEntries(names.rows.map(({ id, name }) => [id, name])),
      { [grouped]: "Todo", [other]: "Todo", [original]: "Canceled" },
    );

    reads.length = 0;
    assert.equal(await update({ organizationId: "other" }), 0);
    assert.equal(await update({ action: "create" }), 0);
    assert.deepEqual(reads, []);
  } finally {
    await f.close();
  }
});
