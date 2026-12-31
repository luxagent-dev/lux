// Failures: a run with many model sessions is deleted one session at a time, so
// it takes many minutes and holds the account's lock through each request; more
// than eight are asked for at once; one refused session keeps the others from
// being deleted, is marked as deleted, or is not tried again; a session that is
// already gone counts as a failure; retries block despite progress or never
// block when every request fails.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { processRunDataDeletions } from "../src/run-data-deletions.ts";
import { seal } from "../src/secrets.ts";
import { pageFixture, person } from "./page-fixture.ts";

test("a deleted run's model sessions are deleted together", async (t) => {
  const f = await pageFixture();
  t.mock.method(console, "error", () => {});
  let open = 0,
    most = 0;
  const asked: string[] = [];
  const answers = new Map<string, number>();
  let limit = Infinity;
  t.mock.method(
    globalThis,
    "fetch",
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      assert.equal(url.hostname, "api.openai.com");
      assert.equal(request.method, "DELETE");
      const id = url.pathname.split("/").at(-1)!;
      asked.push(id);
      const status = asked.length > limit ? 429 : (answers.get(id) ?? 200);
      most = Math.max(most, ++open);
      await new Promise((done) => setTimeout(done, 40));
      open--;
      return Response.json(
        status === 200 ? { id, deleted: true } : { error: { message: "no" } },
        { status },
      );
    },
  );
  await f.pool.query(
    "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
    [f.workspace, seal("sk-test-never-real", `${f.workspace}:openai`)],
  );
  const remove = async (count: number) => {
    const sessions = Array.from(
      { length: count },
      (_, n) =>
        `sess_${randomUUID().slice(0, 8)}_${String(n).padStart(3, "0")}`,
    ).toSorted();
    const run = await f.save("run", {
      state: "completed",
      model: "gpt-6-luna",
      verifierSessionIds: [],
      snapshot: { project: { id: randomUUID() }, agent: { id: randomUUID() } },
    });
    await f.pool.query(
      `INSERT INTO lux_run_data_deletions(id,owner,run_id,requested_by,state,phase,session_ids,provider_total)
       VALUES($1,$2,$3,$4,'deleting','provider',$5,$6)`,
      [randomUUID(), f.workspace, run, person(), sessions, count],
    );
    return { run, sessions };
  };
  const job = async (run: string) =>
    (
      await f.pool.query(
        "SELECT state,phase,attempts,last_error,provider_confirmed FROM lux_run_data_deletions WHERE run_id=$1",
        [run],
      )
    ).rows[0];
  const tick = async () => {
    await f.pool.query(
      "UPDATE lux_run_data_deletions SET next_attempt_at=now()",
    );
    await processRunDataDeletions(1, Date.now() + 10000);
  };
  try {
    const large = await remove(30);
    answers.set(large.sessions[2]!, 404);
    await tick();
    assert.equal(most, 8);
    assert.deepEqual(asked.toSorted(), large.sessions);
    assert.deepEqual(
      (await job(large.run)).provider_confirmed.toSorted(),
      large.sessions,
    );
    await tick();
    assert.equal((await job(large.run)).state, "complete");
    assert.equal(asked.length, 30);

    // One refused session is tried again alone. The others are done.
    asked.length = 0;
    const stuck = await remove(6);
    answers.set(stuck.sessions[1]!, 400);
    await tick();
    const partial = await job(stuck.run);
    assert.equal(partial.phase, "provider");
    assert.equal(partial.attempts, 1);
    assert.match(partial.last_error, /HTTP 400/);
    assert.deepEqual(
      partial.provider_confirmed.toSorted(),
      stuck.sessions.filter((_, index) => index !== 1),
    );
    answers.clear();
    asked.length = 0;
    await tick();
    assert.deepEqual(asked, [stuck.sessions[1]]);
    assert.equal((await job(stuck.run)).state, "complete");

    // The provider accepts five deletions per pass, then rate limits the rest.
    const limited = await remove(40);
    limit = 5;
    const attempts = [];
    for (let pass = 1; pass <= 8; pass++) {
      asked.length = 0;
      await tick();
      const current = await job(limited.run);
      assert.equal(current.provider_confirmed.length, pass * 5);
      assert.equal(current.state, pass === 8 ? "complete" : "deleting");
      attempts.push(current.attempts);
    }
    assert.deepEqual(attempts, [1, 1, 1, 1, 1, 1, 1, 0]);

    const refused = await remove(1);
    limit = 0;
    for (let pass = 1; pass <= 5; pass++) {
      await tick();
      const current = await job(refused.run);
      assert.deepEqual(current.provider_confirmed, []);
      assert.equal(current.attempts, pass);
      assert.equal(current.state, pass === 5 ? "blocked" : "deleting");
    }
  } finally {
    await f.close();
  }
});
