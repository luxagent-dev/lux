// Failures: a private connector's check-in, sent every few seconds, reads each
// of its runs with a separate question while it holds the account's lock; a run
// that ended is not removed; an assignment has another run's websites; the
// order of assignments changes; another workspace's run is used.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { connectorAPI } from "../src/connector-api.ts";
import { digest } from "../src/secrets.ts";
import { WORKER_PROTOCOL } from "../src/worker-protocol.ts";
import { pageFixture } from "./page-fixture.ts";
import { queryWaits } from "./query-waits.ts";

test("a connector check-in reads all its runs together", async (t) => {
  const f = await pageFixture();
  const image = `sha256:${"a".repeat(64)}`;
  const connect = async (runs: number) => {
    const id = randomUUID(),
      token = randomUUID() + randomUUID();
    const beat = {
      acceptWork: false,
      installationId: randomUUID(),
      leaseId: randomUUID(),
      image,
      protocol: WORKER_PROTOCOL,
      machines: [],
      absent: [],
    };
    await f.pool.query(
      "INSERT INTO lux_connectors(id,owner,name,origins,image,capacity,token_hash) VALUES($1,$2,'Office',$3,$4,5,$5)",
      [id, f.workspace, ["http://10.0.0.1"], image, digest(token)],
    );
    const jobs: { run: string; attempt: string; origin: string }[] = [];
    for (let n = 0; n < runs; n++) {
      const origin = `http://10.0.${runs}.${n + 1}`,
        attempt = randomUUID();
      const run = await f.save("run", {
        state: n === 1 ? "completed" : "running",
        snapshot: { project: { origin }, agent: { additionalOrigins: [] } },
      });
      await f.pool.query(
        `INSERT INTO lux_jobs(run_id,owner,attempt_id,token_hash,token_box,state,connector_id,created_at,expires_at)
         VALUES($1,$2,$3,'x','x','active',$4,now()+$5*interval '1 second',now()+interval '1 hour')`,
        [run, f.workspace, attempt, id, n],
      );
      jobs.push({ run, attempt, origin });
    }
    const send = async () => {
      const response = await connectorAPI(
        new Request("https://lux.test/api/connector", {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(beat),
        }),
      );
      assert.equal(response.status, 200);
      return response.json();
    };
    await send();
    return { jobs, send };
  };
  try {
    const one = await connect(1),
      ten = await connect(10);
    const few = await queryWaits(t, one.send, 5);
    const many = await queryWaits(t, ten.send, 5);
    assert.equal(few.result.assignments.length, 1);
    assert.deepEqual(
      many.result.assignments.map(
        (item: {
          runId: string;
          attemptId: string;
          origins: string[];
          action: string;
        }) => [item.runId, item.attemptId, item.origins, item.action],
      ),
      ten.jobs.map((job, n) => [
        job.run,
        job.attempt,
        [job.origin],
        n === 1 ? "remove" : "start",
      ]),
    );
    assert.equal(
      many.statements.length,
      few.statements.length,
      `1 run takes ${few.statements.length} questions; 10 take ${many.statements.length}`,
    );

    // A run that another account has is not found.
    await f.pool.query("UPDATE lux_records SET owner=$1 WHERE id=$2", [
      f.boss,
      ten.jobs[3]!.run,
    ]);
    await assert.rejects(ten.send(), {
      message: "run not found.",
      status: 404,
    });
  } finally {
    await f.close();
  }
});
