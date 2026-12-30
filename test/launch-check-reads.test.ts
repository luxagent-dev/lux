// Failures: checking an agent before a run reads the agent and its project twice;
// the check uses another agent or project; an archived or missing agent is called
// ready.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pageFixture, person } from "./page-fixture.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";

test(
  "checking an agent reads it and its project once",
  { timeout: 120000 },
  async (t) => {
    const f = await pageFixture();
    try {
      const project = (name: string, owner = f.workspace) =>
        f.save(
          "project",
          projectSchema.parse({
            name,
            origin: `https://${name}.example.com`,
          }),
          owner,
        );
      const agent = (projectId: string, data = {}, owner = f.workspace) =>
        f.save(
          "agent",
          {
            ...agentSchema.parse({
              projectId,
              name: "Checkout",
              task: "Check the shop.",
              maxCostCents: 500,
              maxMinutes: 5,
              rules: [{ path: "/*", methods: ["POST"], purpose: "test" }],
            }),
            ...data,
          },
          owner,
        );
      const shop = await project("shop"),
        blog = await project("blog");
      const id = await agent(shop);
      const busy = await agent(blog);
      await f.save("run", {
        agentId: busy,
        state: "running",
        execution: "local",
        snapshot: {
          agent: await f.store.get("agent", busy),
          project: await f.store.get("project", blog),
        },
      });
      const conflict = (body: {
        checks: { label: string; status: string }[];
      }) => body.checks.find((item) => item.label === "Run conflict")!.status;
      const check = (agentId: string) => ({
        path: `/agents/${agentId}/preflight`,
        options: { method: "POST" },
      });
      const { path, options } = check(id);
      const read = await f.waits(t, path, options);
      const result = await read.result.json();
      assert.equal(conflict(result), "pass");
      assert.equal(result.reservation.maxCostCents, 500);
      assert.equal(
        read.statements.filter(
          (sql) =>
            sql ===
            "SELECT data FROM lux_records WHERE owner=$1 AND kind=$2 AND id=$3",
        ).length,
        2,
      );
      const open = async (agentId: string) =>
        (await f.open(check(agentId).path, options)).json();
      const archived = await open(
        await agent(shop, { archivedAt: new Date().toISOString() }),
      );
      assert.equal(archived.ready, false);
      assert(
        archived.checks.some(
          (item: { label: string; status: string; detail: string }) =>
            item.label === "Agent" &&
            item.status === "fail" &&
            item.detail === "Restore this agent before running it.",
        ),
      );
      const other = await open(await agent(blog, { maxCostCents: 700 }));
      assert.notEqual(conflict(other), "pass");
      assert.equal(other.reservation.maxCostCents, 700);
      const outsider = person();
      const theirs = await agent(
        await project("theirs", outsider),
        {},
        outsider,
      );
      for (const missing of [randomUUID(), theirs])
        await assert.rejects(open(missing), {
          status: 404,
          message: "agent not found.",
        });
      await assert.rejects(open(await agent(randomUUID())), {
        status: 404,
        message: "project not found.",
      });
    } finally {
      t.mock.restoreAll();
      await f.close();
    }
  },
);
