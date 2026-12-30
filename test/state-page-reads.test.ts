// Failures: the workspace page reads its connectors twice; it asks for saved
// logins, policy and connectors one after another once the rest is there; a
// saved login is missing from its project; another company's connectors, policy
// or logins show; a policy no longer limits models or where agents run.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pageFixture, person } from "./page-fixture.ts";
import { defaultWorkspacePolicy } from "../src/workspace-policy-inputs.ts";

test(
  "the workspace page asks for its settings together and once",
  { timeout: 120000 },
  async (t) => {
    const f = await pageFixture();
    try {
      const other = `workspace:${randomUUID()}`;
      await f.pool.query(
        "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Other',$2)",
        [other, person()],
      );
      const project = await f.save("project", {
        name: "Shop",
        origin: "https://shop.example.com",
      });
      const hidden = await f.save(
        "project",
        { name: "Other", origin: "https://other.example.com" },
        other,
      );
      for (const [owner, id, name] of [
        [f.workspace, project, "login"],
        [f.workspace, project, "stripe"],
        [other, hidden, "secret"],
      ])
        await f.pool.query(
          "INSERT INTO lux_secrets(owner,project_id,name,value) VALUES($1,$2,$3,'box')",
          [owner, id, name],
        );
      const connector = (owner: string, name: string, revoked = false) =>
        f.pool.query(
          `INSERT INTO lux_connectors(id,owner,name,token_hash,origins,image,capacity,revoked_at)
           VALUES($1,$2,$3,$4,'{https://shop.example.com}',$5,1,CASE WHEN $6 THEN now() END)`,
          [
            randomUUID(),
            owner,
            name,
            randomUUID(),
            `registry.example/lux@sha256:${"a".repeat(64)}`,
            revoked,
          ],
        );
      await connector(other, "Other office");
      await connector(f.workspace, "Old office", true);
      type State = {
        connectors: { name: string }[];
        availableExecutions: string[];
        allowedModels: string[];
        savedCredentials: Record<string, string[]>;
        projects: { id: string }[];
      };
      const state = async () =>
        (await (await f.open("/state")).json()) as State;
      let page = await state();
      assert(!page.availableExecutions.includes("local_worker"));

      await connector(f.workspace, "Office");
      const read = await f.waits(t, "/state");
      assert.equal(read.result.status, 200);
      const count = (table: string) =>
        read.statements.filter((sql) => sql.includes(table)).length;
      assert.equal(count("FROM lux_connectors"), 1);
      assert.equal(count("FROM lux_workspace_policies"), 1);
      assert(read.waits <= 9, `${read.waits} waits`);

      page = (await read.result.json()) as State;
      assert.deepEqual(
        page.connectors.map((item) => item.name),
        ["Office", "Old office"],
      );
      assert(page.availableExecutions.includes("local_worker"));
      assert.deepEqual(
        page.projects.map((item) => item.id),
        [project],
      );
      assert.deepEqual(page.savedCredentials, {
        [project]: ["login", "stripe"],
      });
      const models = page.allowedModels;
      assert(models.length > 1);
      await f.pool.query(
        "INSERT INTO lux_workspace_policies(owner,policy) VALUES($1,$2)",
        [
          f.workspace,
          {
            ...defaultWorkspacePolicy,
            models: [models[0]],
            executions: ["openai_hosted"],
          },
        ],
      );
      page = await state();
      assert.deepEqual(page.allowedModels, [models[0]]);
      assert(!page.availableExecutions.includes("local_worker"));
      const own = person();
      const personal = (await (
        await f.open("/state", { actor: own, owner: own })
      ).json()) as State;
      assert.deepEqual(personal.connectors, []);
      assert.deepEqual(personal.projects, []);
    } finally {
      t.mock.restoreAll();
      await f.close();
    }
  },
);
