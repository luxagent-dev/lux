// Failures: marking a benchmark reads each fix check and its cost after the one
// before; a check's cost is counted twice, or for a bug of another run; one
// unknown cost is saved as a smaller sum; the run's own cost is mixed up with a
// check's.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pageFixture } from "./page-fixture.ts";

test("a benchmark reads the costs of all its checks together", async (t) => {
  process.env.LUX_OPERATOR_USER_IDS = "user_operator";
  const f = await pageFixture();
  const owner = "clerk:user_operator";
  const run = async (micros: number | null, data: object = {}) => {
    const sessionId = `session-${randomUUID()}`;
    const id = await f.save(
      "run",
      {
        state: "completed",
        completedAt: new Date().toISOString(),
        execution: "openai_hosted",
        sessionId,
        verifierSessionIds: [],
        model: "gpt-6.2-sol",
        snapshot: {
          project: { origin: "https://github.com/acme/shop" },
          agent: {},
        },
        ...data,
      },
      owner,
    );
    await f.pool.query(
      "INSERT INTO lux_sessions(session_id,run_id,owner,closed) VALUES($1,$2,$3,true)",
      [sessionId, id, owner],
    );
    if (micros !== null)
      await f.pool.query(
        `INSERT INTO lux_model_usage(owner,run_id,session_id,turn_id,phase,model,state,input_tokens,output_tokens,estimated_usd_micros)
         VALUES($1,$2,$3,'__session__','explore','gpt-6.2-sol','estimated',1,1,$4)`,
        [owner, id, sessionId, micros],
      );
    return id;
  };
  const investigation = async (own: number, checks: (number | null)[]) => {
    const id = await run(own, {
      investigation: { repository: "acme/shop", commit: "a".repeat(40) },
    });
    const findingId = await f.save(
      "finding",
      { runId: id, status: "confirmed" },
      owner,
    );
    for (const micros of checks)
      await run(micros, { nativeCheck: { findingId } });
    return { id, findingId };
  };
  const mark = (id: string, findingId: string) => ({
    path: `/operator/benchmarks/${id}`,
    options: {
      actor: owner,
      owner,
      method: "PUT",
      body: { results: [{ findingId, result: "confirmed" }] },
    },
  });
  const saved = async (id: string) =>
    (
      await f.pool.query(
        "SELECT usd_micros::int AS run,check_usd_micros::int AS checks FROM lux_benchmark_runs WHERE run_id=$1",
        [id],
      )
    ).rows[0];
  try {
    const few = await investigation(500, [1]);
    const many = await investigation(700, [1, 20, 300, 4000, 50000, 6, 7, 8]);
    const count = async ({ id, findingId }: typeof few) => {
      const { path, options } = mark(id, findingId);
      const { result, waits } = await f.waits(t, path, options);
      assert.equal(result.status, 200);
      return waits;
    };
    const [small, large] = [await count(few), await count(many)];
    assert.deepEqual(await saved(few.id), { run: 500, checks: 1 });
    assert.deepEqual(await saved(many.id), { run: 700, checks: 54342 });

    const none = await investigation(900, []);
    await count(none);
    assert.deepEqual(await saved(none.id), { run: 900, checks: 0 });
    const unknown = await investigation(900, [1, null, 2]);
    await count(unknown);
    assert.deepEqual(await saved(unknown.id), { run: 900, checks: null });
    // The database takes five questions at once.
    assert(
      large - small <= 4,
      `${small} waits with one check, ${large} with eight.`,
    );
  } finally {
    await f.close();
  }
});
