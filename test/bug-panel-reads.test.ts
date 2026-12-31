// Failures: opening a bug's Jira, Linear or GitHub panel reads the bug twice, or
// waits for one answer before it asks for the next; a bug that is gone, or that
// belongs to someone else, opens; a panel that never reads the bug itself stops
// checking it; the saved issue or the connected project is lost.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pageFixture, person } from "./page-fixture.ts";
import { seal } from "../src/secrets.ts";

test(
  "a bug's issue panels read the bug once",
  { timeout: 60000 },
  async (t) => {
    const f = await pageFixture();
    try {
      const save = async (owner: string) => {
        const project = await f.save(
          "project",
          {
            name: "Shop",
            origin: "https://shop.example.com",
            references: ["https://github.com/acme/shop"],
          },
          owner,
        );
        const run = await f.save("run", { state: "completed" }, owner);
        const fields = {
          projectId: project,
          runId: run,
          title: "Total is wrong",
          severity: "high",
          surface: "/cart",
          impact: "People pay too much.",
          expected: "10",
          actual: "12",
          steps: "Open the cart.",
          evidenceIds: [],
          status: "confirmed",
        };
        const id = await f.save("finding", fields, owner);
        return {
          id,
          copy: await f.save(
            "finding",
            { ...fields, status: "duplicate", duplicateOf: id },
            owner,
          ),
        };
      };
      const { id, copy } = await save(f.workspace);
      await f.pool.query(
        "INSERT INTO lux_jira_links(owner,finding_id,issue_key,issue_url) VALUES($1,$2,'SHOP-7','https://acme.atlassian.net/browse/SHOP-7')",
        [f.workspace, id],
      );
      await f.pool.query(
        `INSERT INTO lux_linear_links(owner,finding_id,issue_id,issue_identifier,issue_url,issue_state_name,issue_state_type)
       VALUES($1,$2,$3,'ENG-4','https://linear.app/acme/issue/ENG-4','Todo','unstarted')`,
        [f.workspace, id, randomUUID()],
      );
      const measure = async (path: string) => {
        const { result, waits, statements } = await f.waits(t, path);
        return {
          body: await result.json(),
          waits,
          records: statements.filter((text) =>
            text.startsWith(
              "SELECT data FROM lux_records WHERE owner=$1 AND kind=$2",
            ),
          ).length,
        };
      };
      const jira = await measure(`/findings/${id}/jira`);
      assert.deepEqual(jira.body, {
        issue: {
          key: "SHOP-7",
          url: "https://acme.atlassian.net/browse/SHOP-7",
        },
        project: null,
      });
      assert.equal(jira.records, 1);
      await f.pool.query(
        `INSERT INTO lux_jira_connections(owner,site_url,email,token_box,project_key,project_name,issue_type_id)
       VALUES($1,'https://acme.atlassian.net','maya@lux.test',$2,'SHOP','Shop','1')`,
        [f.workspace, seal("synthetic", `${f.workspace}:jira:token`)],
      );
      const unsent = await measure(`/findings/${copy}/jira`);
      assert.deepEqual(unsent.body, {
        issue: null,
        project: { key: "SHOP", name: "Shop" },
      });
      assert.equal(unsent.records, 1);
      const github = await measure(`/findings/${id}/github-issue`);
      assert.equal(github.body.repository, "acme/shop");
      // The bug and its project.
      assert.equal(github.records, 2);
      const linear = await measure(`/findings/${id}/linear`);
      assert.equal(linear.body.identifier, "ENG-4");
      assert.equal(linear.records, 1);
      assert(jira.waits < linear.waits, `${jira.waits} ${linear.waits}`);
      const context = await measure(`/findings/${id}/linear/context`);
      assert.equal(
        context.body.issue?.identifier ?? context.body.link?.identifier,
        "ENG-4",
        JSON.stringify(context.body),
      );
      // A copy shows the first bug's issue.
      const repeat = await measure(`/findings/${copy}/linear`);
      assert.equal(repeat.body.identifier, "ENG-4");
      assert.equal(repeat.records, 2);
      const copied = await measure(`/findings/${copy}/linear/context`);
      assert.deepEqual(copied.body, context.body);
      // The copy and the first bug.
      assert.deepEqual([context.records, copied.records], [1, 2]);

      const stranger = person();
      const other = await save(stranger);
      for (const missing of [randomUUID(), other.id])
        for (const path of [
          "jira",
          "github-issue",
          "linear",
          "linear/context",
          "linear/teams",
        ])
          await assert.rejects(
            f.open(`/findings/${missing}/${path}`),
            { status: 404 },
            path,
          );
      for (const [path, body] of [
        ["jira", {}],
        ["github-issue", { repository: "acme/shop" }],
        ["linear/search", { query: "cart" }],
        ["linear", { teamId: randomUUID() }],
      ] as const)
        await assert.rejects(
          f.open(`/findings/${other.id}/${path}`, { method: "POST", body }),
          { status: 404 },
          path,
        );
      // Personal workspaces find the bug another way.
      const own = await f.open(`/findings/${other.id}/jira`, {
        actor: stranger,
        owner: stranger,
      });
      assert.deepEqual(await own.json(), { issue: null, project: null });
      await assert.rejects(
        f.open(`/findings/${id}/jira`, { actor: stranger, owner: stranger }),
        { status: 404 },
      );
    } finally {
      await f.close();
    }
  },
);
