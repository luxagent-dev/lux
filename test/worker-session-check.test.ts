// Failures: saving a run's progress asks about each of its sessions separately;
// a session from another run or account, or one that doesn't exist, is accepted;
// a session named twice is refused; no session at all is refused; a deadline
// after the worker's limit is accepted, or the limit is read when none is sent.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { pageFixture, person } from "./page-fixture.ts";
import { queryWaits } from "./query-waits.ts";
import { digest } from "../src/secrets.ts";
import { workerAPI } from "../src/worker-api.ts";

test(
  "saving a run's progress checks its sessions together",
  { timeout: 120000 },
  async (t) => {
    const f = await pageFixture();
    try {
      const token = randomBytes(32).toString("hex");
      const run = async (sessions: string[], owner = f.workspace) => {
        const id = await f.save(
          "run",
          {
            state: "testing",
            phase: "explore",
            actions: 0,
            deadline: Date.now() + 600000,
            verifierSessionIds: [],
            snapshot: {
              project: { id: randomUUID(), mcps: [] },
              agent: { id: randomUUID(), mcpTools: [] },
            },
          },
          owner,
        );
        for (const session of sessions)
          await f.pool.query(
            "INSERT INTO lux_sessions(session_id,run_id,owner) VALUES($1,$2,$3)",
            [session, id, owner],
          );
        return id;
      };
      const id = await run(["one", "two", "three", "four"]);
      await run(["other-run"]);
      await run(["other-owner"], person());
      await f.pool.query(
        "INSERT INTO lux_jobs(run_id,owner,token_hash,token_box,attempt_id,state,expires_at) VALUES($1,$2,$3,'unused',$4,'active',now()+interval '10 minutes')",
        [id, f.workspace, digest(token), randomUUID()],
      );
      const save = async (changes: object) =>
        (
          await (
            await workerAPI(
              new Request("https://lux.test/api/worker/store", {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  authorization: `Bearer ${token}`,
                },
                body: JSON.stringify({
                  runId: id,
                  requestId: randomUUID(),
                  method: "update",
                  args: ["run", id, changes],
                }),
              }),
              "store",
            )
          ).json()
        ).value;
      const progress = {
        sessionId: "one",
        explorerSessionId: "one",
        verifierSessionIds: ["two", "three", "four"],
      };
      const read = await queryWaits(t, () => save(progress), 0);
      assert.deepEqual(read.result.verifierSessionIds, [
        "two",
        "three",
        "four",
      ]);
      assert.equal(read.result.sessionId, "one");
      const count = (part: string) =>
        read.statements.filter((sql) => sql.includes(part)).length;
      assert.equal(count("FROM lux_sessions WHERE"), 1);
      assert.equal(count("SELECT expires_at FROM lux_jobs"), 0);

      for (const session of ["other-run", "other-owner", "missing"])
        for (const changes of [
          { sessionId: session },
          { explorerSessionId: session },
          { verifierSessionIds: ["two", session, "three"] },
        ])
          await assert.rejects(
            save(changes),
            { status: 403, message: "Session is outside this run." },
            JSON.stringify(changes),
          );
      const plain = await queryWaits(t, () => save({ toolCalls: 3 }), 0);
      assert.equal(plain.result.toolCalls, 3);
      assert(
        !plain.statements.some((sql) => /FROM lux_sessions WHERE/.test(sql)),
      );
      assert.deepEqual(plain.result.verifierSessionIds, [
        "two",
        "three",
        "four",
      ]);

      const minutes = (value: number) => Date.now() + value * 60000;
      const near = minutes(7);
      assert.equal((await save({ deadline: near })).deadline, near);
      await assert.rejects(save({ deadline: minutes(9) }), {
        message: "Run exceeds its hard limit.",
      });
    } finally {
      t.mock.restoreAll();
      await f.close();
    }
  },
);
