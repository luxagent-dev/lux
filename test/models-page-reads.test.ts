// Failures: the model list reads the workspace policy twice and asks for each
// setting after the one before it; the default is not the saved one, or is a
// model that the policy forbids or that nothing can pay for; another account's
// default shows.
import test from "node:test";
import assert from "node:assert/strict";
import { pageFixture, person } from "./page-fixture.ts";
import { defaultWorkspacePolicy } from "../src/workspace-policy-inputs.ts";
import { modelProvider, PREFERRED_MODELS } from "../src/models.ts";
import type { ModelId } from "../src/models.ts";

test(
  "the model list asks for its settings together and once",
  { timeout: 120000 },
  async (t) => {
    const f = await pageFixture();
    try {
      type Page = {
        defaultModel: ModelId;
        models: { id: ModelId; allowed: boolean }[];
      };
      const read = await f.waits(t, "/models");
      const page = (await read.result.json()) as Page;
      const count = (table: string) =>
        read.statements.filter((sql) => sql.includes(table)).length;
      assert.equal(count("lux_workspace_policies"), 1);
      assert.equal(count("lux_launch_defaults"), 1);
      assert(read.waits <= 6, `${read.waits} waits`);
      assert(page.models.every((item) => item.allowed));

      const models = async (actor = f.boss, owner = f.workspace) =>
        (await (await f.open("/models", { actor, owner })).json()) as Page;
      // Not the model that Lux prefers, so the policy has to decide.
      const claude = page.models.findLast(
        (item) =>
          modelProvider(item.id) === "anthropic" &&
          !PREFERRED_MODELS.some(([, model]) => model === item.id),
      )!.id;
      await f.pool.query(
        "INSERT INTO lux_workspace_policies(owner,policy) VALUES($1,$2)",
        [f.workspace, { ...defaultWorkspacePolicy, models: [claude] }],
      );
      const limited = await models();
      assert.deepEqual(
        limited.models.filter((item) => item.allowed).map((item) => item.id),
        [claude],
      );
      // The policy and a saved key decide the default together.
      await f.pool.query(
        `INSERT INTO lux_provider_keys(owner,provider,value,validated) VALUES($1,'anthropic','box',true)`,
        [f.workspace],
      );
      assert.equal((await models()).defaultModel, claude);
      const saved = page.models.find((item) => item.id !== page.defaultModel)!;
      await f.pool.query(
        "INSERT INTO lux_launch_defaults(owner,settings) VALUES($1,$2)",
        [f.workspace, { model: saved.id }],
      );
      assert.equal((await models()).defaultModel, saved.id);
      const own = person();
      const personal = await models(own, own);
      assert.equal(personal.defaultModel, page.defaultModel);
      assert(personal.models.every((item) => item.allowed));
    } finally {
      t.mock.restoreAll();
      await f.close();
    }
  },
);
