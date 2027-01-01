// Failures: the review of a fix check reads the same bug, run and project again
// and again; a bug's own problem is hidden by a missing agent or project; a
// duplicate is checked instead of its original; the time limit ignores the
// choice, the agent or the account; unfinished cleanup passes.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pageFixture } from "./page-fixture.ts";
import { queryWaits } from "./query-waits.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { prepareNativeFix } from "../src/native-execution.ts";

test("a fix check's review reads each record once", async (t) => {
  const f = await pageFixture();
  try {
    const project = await f.store.insert(
      "project",
      projectSchema.parse({ origin: "https://shop.example.com" }),
    );
    const agent = await f.store.insert(
      "agent",
      agentSchema.parse({
        projectId: project.id,
        execution: "openai_hosted",
        task: "Check the shop.",
        maxMinutes: 30,
        maxCostCents: 100,
      }),
    );
    const run = (data: object = {}) =>
      f.save("run", {
        projectId: project.id,
        agentId: agent.id,
        execution: "openai_hosted",
        state: "completed",
        completedAt: new Date().toISOString(),
        snapshot: { project, agent },
        ...data,
      });
    const finding = async (data: object = {}) =>
      f.save("finding", {
        projectId: project.id,
        runId: await run(),
        status: "confirmed",
        severity: "high",
        title: "Broken cart",
        expected: "$42",
        actual: "$43",
        surface: "https://shop.example.com",
        steps: ["Open cart"],
        evidenceIds: [],
        ...data,
      });
    const id = await finding();
    const path = (of: string) => `/findings/${of}/verify-fix`;
    const { result, waits, statements } = await f.waits(t, path(id));
    const review = await result.json();
    assert.equal(review.findingId, id);
    assert.equal(review.target, project.origin);
    assert.equal(review.sourceRunId, (await f.store.get("finding", id)).runId);
    const limit = async (query = "") =>
      (await (await f.open(path(id) + query)).json()).maxMinutes;
    assert.equal(await limit(), 30);
    await f.pool.query(
      "INSERT INTO lux_launch_defaults(owner,settings) VALUES($1,$2)",
      [f.workspace, { verificationMaxMinutes: 12 }],
    );
    assert.equal(await limit(), 12);
    assert.equal(await limit("?maxMinutes=7"), 7);
    // A wrong choice is refused before anything is read.
    const wrong = await queryWaits(t, () =>
      assert.rejects(f.open(path(id) + "?maxMinutes=0")),
    );
    assert(
      !wrong.statements.some((one) => one.includes("lux_launch_defaults")),
    );

    // A duplicate is checked through its original, in the run that saw it.
    const copy = await finding({ status: "duplicate", duplicateOf: id });
    const prepared = await prepareNativeFix(f.store, copy);
    assert.equal(prepared.nativeCheck.findingId, id);
    assert.equal(
      prepared.nativeCheck.sourceRunId,
      (await f.store.get("finding", copy)).runId,
    );

    const refused = async (of: string, message: RegExp, status: number) =>
      assert.rejects(f.open(path(of)), { message, status });
    await refused(randomUUID(), /finding not found/i, 404);
    await refused(await finding({ status: "dismissed" }), /actionable/, 409);
    // What is wrong with the bug is said, even if its agent is gone too.
    const nobody = randomUUID();
    await refused(
      await finding({
        runId: await run({ state: "running", agentId: nobody }),
      }),
      /Finish the original run/,
      409,
    );
    const source = await run({ agentId: nobody });
    await f.save("resource", { runId: source, state: "pending" });
    await refused(
      await finding({ runId: source, projectId: nobody }),
      /cleanup is incomplete/,
      409,
    );
    await refused(
      await finding({ projectId: nobody }),
      /project not found/i,
      404,
    );
    await refused(
      await finding({ runId: await run({ agentId: nobody }) }),
      /agent not found/i,
      404,
    );
    assert(
      waits <= 8 && statements.length <= 12,
      `The review waited ${waits} times for ${statements.length} answers.`,
    );
  } finally {
    await f.close();
  }
});
