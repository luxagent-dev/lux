// Failures: a customer whose run is slow to delete holds up the deletions of
// every other customer; two deletions of one customer wait for each other and
// hold database connections; a deletion is done twice, or left claimed; one
// that fails stops the others; one starts after the time is up.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { processRunDataDeletions } from "../src/run-data-deletions.ts";
import { digest } from "../src/secrets.ts";
import { pageFixture, person } from "./page-fixture.ts";
import { createServer } from "node:http";
import { workTogether } from "./work-together.ts";

test("run deletions of several customers go together", async (t) => {
  const f = await pageFixture();
  t.mock.method(console, "error", () => {});
  t.mock.method(console, "warn", () => {});
  const names = new Map<string, string>();
  const open = new Map<string, number>();
  const lists = workTogether();
  let refuse = "";
  const storage = createServer(async (request, response) => {
    const url = new URL(request.url!, "http://storage");
    const owner = names.get(
      (url.searchParams.get("prefix") ?? "").split("/")[1]!,
    );
    if (request.method !== "GET" || !owner) return response.end();
    open.set(owner, (open.get(owner) ?? 0) + 1);
    assert.equal(open.get(owner), 1, "One customer goes one at a time.");
    await lists.work();
    open.delete(owner);
    response.setHeader("content-type", "application/xml");
    if (owner === refuse) response.statusCode = 403;
    response.end(
      owner === refuse
        ? "<Error><Code>AccessDenied</Code></Error>"
        : "<ListBucketResult><IsTruncated>false</IsTruncated><KeyCount>0</KeyCount></ListBucketResult>",
    );
  });
  await new Promise<void>((done) => storage.listen(0, "127.0.0.1", done));
  Object.assign(process.env, {
    AWS_ENDPOINT_URL_S3: `http://127.0.0.1:${(storage.address() as { port: number }).port}`,
    AWS_REGION: "us-east-1",
    AWS_ACCESS_KEY_ID: "local-test",
    AWS_SECRET_ACCESS_KEY: "local-test",
    S3_BUCKET: "lux-test",
  });
  const customer = async () => {
    const owner = `workspace:${randomUUID()}`;
    names.set(digest(owner), owner);
    await f.pool.query(
      "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Company',$2)",
      [owner, f.boss],
    );
    return owner;
  };
  const remove = async (owner: string) => {
    const run = await f.save(
      "run",
      {
        state: "completed",
        verifierSessionIds: [],
        snapshot: {
          project: { id: randomUUID() },
          agent: { id: randomUUID() },
        },
      },
      owner,
    );
    await f.pool.query(
      "INSERT INTO lux_run_data_deletions(id,owner,run_id,requested_by,state) VALUES($1,$2,$3,$4,'deleting')",
      [randomUUID(), owner, run, person()],
    );
  };
  const jobs = async () =>
    (
      await f.pool.query(
        "SELECT owner,state,attempts,lease_id FROM lux_run_data_deletions ORDER BY sequence",
      )
    ).rows;
  try {
    const owners = [await customer(), await customer(), await customer()];
    for (const owner of owners) await remove(owner);
    lists.expect(3);
    const done = await processRunDataDeletions(3, Date.now() + 10000);
    assert.equal(lists.most, 3);
    assert.equal(done, 3);
    for (const job of await jobs()) {
      assert.equal(job.state, "complete");
      assert.equal(job.lease_id, null);
    }

    // Two ticks at once don't do the same one, and one customer waits in turn.
    lists.expect(2);
    for (const owner of [owners[0]!, owners[0]!, owners[1]!])
      await remove(owner);
    const both = await Promise.all([
      processRunDataDeletions(3, Date.now() + 10000),
      processRunDataDeletions(3, Date.now() + 10000),
    ]);
    assert.equal(both[0] + both[1], 3);
    assert((await jobs()).every((job) => job.state === "complete"));
    assert.equal(lists.most, 2);

    // One that storage refuses is tried later. The others still finish.
    refuse = owners[0]!;
    for (const owner of owners) await remove(owner);
    await processRunDataDeletions(3, Date.now() + 10000);
    const last = (await jobs()).slice(-3);
    assert.deepEqual(
      last.map((job) => [job.state, job.attempts, job.lease_id]),
      [
        ["deleting", 1, null],
        ["complete", 0, null],
        ["complete", 0, null],
      ],
    );

    refuse = "";
    await remove(owners[1]!);
    assert.equal(await processRunDataDeletions(3, Date.now() - 1), 0);
    assert.equal((await jobs()).at(-1)!.state, "deleting");
  } finally {
    await f.close();
    storage.closeAllConnections();
    await new Promise((done) => storage.close(done));
  }
});
