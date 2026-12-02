// Failure modes: cross-account keys; unbounded batches or SDK retries; missing
// or partial S3 confirmation; a slow store exceeding the maintenance deadline.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { deleteEvidenceBatch } from "../src/evidence-bucket.ts";
import { digest } from "../src/secrets.ts";

test("bulk evidence deletion validates ownership and requires per-object confirmation", async () => {
  const owner = "test:deletion",
    runId = randomUUID();
  const rows = Array.from({ length: 3 }, () => {
    const id = randomUUID();
    return { runId, id, key: `evidence/${digest(owner)}/${runId}/${id}.json` };
  });
  let calls = 0,
    mode = "all";
  const server = createServer(async (request, response) => {
    calls++;
    assert.equal(request.method, "POST");
    const parts: Buffer[] = [];
    for await (const chunk of request) parts.push(chunk);
    const body = Buffer.concat(parts).toString();
    for (const row of rows) assert(body.includes(row.key));
    if (mode === "failure") return response.writeHead(503).end();
    if (mode === "slow") {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    const confirmed =
      mode === "partial" ? rows.slice(0, 1) : mode === "missing" ? [] : rows;
    response.writeHead(200, { "content-type": "application/xml" });
    response.end(
      `<DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${confirmed.map((row) => `<Deleted><Key>${row.key}</Key></Deleted>`).join("")}${mode === "partial" ? `<Error><Key>${rows[1]!.key}</Key><Code>AccessDenied</Code></Error>` : ""}</DeleteResult>`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address !== "string");
  Object.assign(process.env, {
    AWS_ENDPOINT_URL_S3: `http://127.0.0.1:${address.port}`,
    AWS_REGION: "us-east-1",
    AWS_ACCESS_KEY_ID: "local-test",
    AWS_SECRET_ACCESS_KEY: "local-test",
    S3_BUCKET: "lux-test",
  });
  try {
    await assert.rejects(deleteEvidenceBatch("test:other", rows));
    assert.equal(calls, 0);
    await assert.rejects(
      deleteEvidenceBatch(
        owner,
        Array.from({ length: 101 }, () => rows[0]!),
      ),
    );
    assert.equal(calls, 0);
    assert.deepEqual(
      (await deleteEvidenceBatch(owner, rows)).confirmed,
      new Set(rows.map((row) => row.id)),
    );
    mode = "partial";
    assert.deepEqual(
      (await deleteEvidenceBatch(owner, rows)).confirmed,
      new Set([rows[0]!.id]),
    );
    mode = "missing";
    assert.equal((await deleteEvidenceBatch(owner, rows)).confirmed.size, 0);
    mode = "failure";
    const before = calls;
    await assert.rejects(deleteEvidenceBatch(owner, rows));
    assert.equal(calls - before, 1);
    mode = "slow";
    const started = performance.now();
    await assert.rejects(deleteEvidenceBatch(owner, rows, Date.now() + 50));
    assert(performance.now() - started < 500);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
