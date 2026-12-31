// Failures: deleting a large run takes one step for every 20 files, so it runs
// for many minutes; a file or a saved conversation stays; the count of deleted
// files is wrong; another run's or account's data goes too; a file that storage
// keeps is reported as deleted; storage is asked for more files than it allows.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { pageFixture, person } from "./page-fixture.ts";
import { processRunDataDeletions } from "../src/run-data-deletions.ts";
import { digest } from "../src/secrets.ts";
import { captureScheduleWaits } from "../src/schedule-waits.ts";

test("a large run is deleted in a few steps", { timeout: 60000 }, async (t) => {
  const objects = new Set<string>();
  const batches: number[] = [];
  let kept = "";
  const storage = createServer(async (request, response) => {
    const url = new URL(request.url!, "http://storage");
    response.setHeader("content-type", "application/xml");
    if (request.method === "GET") {
      assert.equal(url.searchParams.get("list-type"), "2");
      const limit = Number(url.searchParams.get("max-keys"));
      const all = [...objects]
        .filter((key) => key.startsWith(url.searchParams.get("prefix")!))
        .toSorted();
      const page = all.slice(0, limit);
      return response.end(
        `<ListBucketResult><IsTruncated>${all.length > limit}</IsTruncated>${all.length > limit ? "<NextContinuationToken>next</NextContinuationToken>" : ""}<KeyCount>${page.length}</KeyCount>${page.map((key) => `<Contents><Key>${key}</Key><Size>1</Size></Contents>`).join("")}</ListBucketResult>`,
      );
    }
    assert.equal(request.method, "POST");
    let body = "";
    for await (const chunk of request) body += chunk;
    const keys = [...body.matchAll(/<Key>([^<]*)<\/Key>/g)].map(
      (match) => match[1]!,
    );
    batches.push(keys.length);
    for (const key of keys) if (key !== kept) objects.delete(key);
    response.end(
      `<DeleteResult>${keys.map((key) => (key === kept ? `<Error><Key>${key}</Key><Code>AccessDenied</Code></Error>` : `<Deleted><Key>${key}</Key></Deleted>`)).join("")}</DeleteResult>`,
    );
  });
  await new Promise<void>((done) => storage.listen(0, "127.0.0.1", done));
  Object.assign(process.env, {
    AWS_ENDPOINT_URL_S3: `http://127.0.0.1:${(storage.address() as AddressInfo).port}`,
    AWS_REGION: "us-east-1",
    AWS_ACCESS_KEY_ID: "local-test",
    AWS_SECRET_ACCESS_KEY: "local-test",
    S3_BUCKET: "lux-test",
  });
  const f = await pageFixture();
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "error", () => {});
  try {
    const store = async (run: string, files: number, sessions: number) => {
      const keys = Array.from(
        { length: files },
        () => `evidence/${digest(f.workspace)}/${run}/${randomUUID()}.json`,
      );
      for (const key of keys) objects.add(key);
      await f.pool.query(
        `INSERT INTO lux_funded_sessions(id,owner,run_id,attempt,value)
         SELECT $2::text||n,$1,$2::uuid,'attempt-'||n,'sealed' FROM generate_series(1,$3::int) n`,
        [f.workspace, run, sessions],
      );
      return keys;
    };
    const due = Date.now();
    const save = async (files: number, sessions: number) => {
      const agentId = await f.save("agent", {
        intervalMinutes: 60,
        nextRunAt: due,
      });
      const id = await f.save("run", {
        agentId,
        scheduled: true,
        state: "completed",
        verifierSessionIds: [],
        snapshot: {
          project: { id: randomUUID() },
          agent: {
            id: agentId,
            nextRunAt: due + 30000,
            scheduleWaitingSince: due,
          },
        },
      });
      return { id, agentId, keys: await store(id, files, sessions) };
    };
    const remove = (run: string) =>
      f.pool.query(
        "INSERT INTO lux_run_data_deletions(id,owner,run_id,requested_by,state) VALUES($1,$2,$3,$4,'deleting')",
        [randomUUID(), f.workspace, run, person()],
      );
    const job = async (run: string) =>
      (
        await f.pool.query(
          "SELECT state,phase,artifacts_deleted,last_error FROM lux_run_data_deletions WHERE run_id=$1",
          [run],
        )
      ).rows[0];
    const saved = async (run: string) =>
      (
        await f.pool.query(
          "SELECT count(*)::int AS n FROM lux_funded_sessions WHERE run_id=$1 AND value<>''",
          [run],
        )
      ).rows[0].n;
    const other = await save(3, 2);
    const large = await save(250, 230);
    await captureScheduleWaits(f.pool, due);
    const waiting = async () =>
      (await f.pool.query("SELECT agent_id FROM lux_schedule_waits")).rows.map(
        (row) => row.agent_id,
      );
    assert.equal((await waiting()).length, 2);
    await remove(large.id);
    let ticks = 0;
    while ((await job(large.id)).state !== "complete" && ticks < 30) {
      ticks++;
      await processRunDataDeletions(1, Date.now() + 10000);
    }
    const ended = await job(large.id);
    assert.equal(ended.state, "complete", JSON.stringify(ended));
    assert.equal(ended.artifacts_deleted, 250);
    assert.equal(await saved(large.id), 0);
    assert.deepEqual(await waiting(), [other.agentId]);
    assert.deepEqual([...objects].toSorted(), other.keys.toSorted());
    assert.equal(await saved(other.id), 2);
    assert.deepEqual(batches, [100, 100, 50]);
    assert.equal(ticks, 1);

    // A file that storage keeps is counted as kept, and is tried again.
    const stuck = await save(30, 0);
    kept = stuck.keys[7]!;
    await remove(stuck.id);
    await processRunDataDeletions(1, Date.now() + 10000);
    const partial = await job(stuck.id);
    assert.equal(partial.state, "deleting");
    assert.equal(partial.phase, "artifacts");
    assert.equal(partial.artifacts_deleted, 29);
    assert.match(partial.last_error, /not confirmed every deletion/);
    assert(objects.has(kept));
    kept = "";
    await f.pool.query(
      "UPDATE lux_run_data_deletions SET next_attempt_at=now()",
    );
    await processRunDataDeletions(1, Date.now() + 10000);
    assert.equal((await job(stuck.id)).artifacts_deleted, 30);
    assert.equal(objects.size, 3);
  } finally {
    await f.close();
    storage.closeAllConnections();
    await new Promise((done) => storage.close(done));
  }
});
