// Failures: whether runs are cleaned up takes three questions, one after another,
// and a transaction that deletes something can't ask them together; a worker, resource or
// session counts for another run; unfinished cleanup looks complete.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pageFixture } from "./page-fixture.ts";
import { queryWaits } from "./query-waits.ts";
import { cleanupConfirmed, runsCleanup } from "../src/customer-lifecycle.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";

test("the cleanup of several runs is read in one wait", async (t) => {
  const f = await pageFixture();
  try {
    const project = await f.store.insert(
      "project",
      projectSchema.parse({ origin: "https://shop.example.com" }),
    );
    const agent = await f.store.insert(
      "agent",
      agentSchema.parse({ projectId: project.id, execution: "local_worker" }),
    );
    const run = async () =>
      f.store.get(
        "run",
        await f.save("run", {
          projectId: project.id,
          agentId: agent.id,
          state: "completed",
          completedAt: new Date().toISOString(),
          verifierSessionIds: [],
          snapshot: { project, agent },
        }),
      );
    const clean = await run(),
      working = await run(),
      open = await run(),
      left = await run();
    for (const [one, state] of [
      [clean, "retired"],
      [working, "active"],
      [open, "retired"],
      [left, "retired"],
    ] as const)
      await f.pool.query(
        `INSERT INTO lux_jobs(run_id,owner,attempt_id,state,token_hash,token_box,expires_at)
         VALUES($1,$2,$3,$4,'','',now()+interval '1 hour')`,
        [one.id, f.workspace, randomUUID(), state],
      );
    const session = `sess_${randomUUID()}`;
    await f.pool.query(
      "INSERT INTO lux_sessions(session_id,run_id,owner,closed) VALUES($1,$2,$3,false)",
      [session, open.id, f.workspace],
    );
    const resource = await f.save("resource", {
      runId: left.id,
      state: "pending",
    });
    const runs = [clean, working, open, left];
    await Promise.all(runs.map(() => f.pool.query("SELECT 1")));
    const { result, waits, statements } = await queryWaits(t, () =>
      runsCleanup(f.store, runs),
    );
    assert.deepEqual(
      result.map(({ worker, sessions, resources, cleanupComplete }) => [
        worker?.state,
        sessions.map((one) => one.session_id),
        resources.map((one) => one.id),
        cleanupComplete,
      ]),
      [
        ["retired", [], [], true],
        ["active", [], [], false],
        ["retired", [session], [], false],
        ["retired", [], [resource], false],
      ],
    );
    assert.equal(
      await cleanupConfirmed(f.store, { projectId: project.id }),
      false,
    );
    assert(result[0]!.worker!.expires_at > new Date());
    assert.equal(statements.length, 1);
    await f.store.transaction(async () =>
      assert.equal(
        (await runsCleanup(f.store, [clean]))[0]!.cleanupComplete,
        true,
      ),
    );
    assert.deepEqual(await runsCleanup(f.store, []), []);
    assert.equal(waits, 1);
  } finally {
    await f.close();
  }
});
