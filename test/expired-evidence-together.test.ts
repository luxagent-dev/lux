// Failures: slow storage for one account keeps every other account's expired
// evidence; more than three deletions are open at once; a refused deletion loses
// its record, or stops the others; a deletion begins after the deadline; evidence
// that hasn't expired is deleted.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { pageFixture, person } from "./page-fixture.ts";
import { deleteExpiredEvidence } from "../src/evidence-retention.ts";
import { digest } from "../src/secrets.ts";
import { workTogether } from "./work-together.ts";

test("expired evidence of several accounts is deleted together", async (t) => {
  const f = await pageFixture();
  for (const method of ["log", "info", "warn", "error"] as const)
    t.mock.method(console, method, () => {});
  const answers = workTogether();
  let refused = "",
    requests = 0;
  const storage = createServer(async (request, response) => {
    requests++;
    const parts: Buffer[] = [];
    for await (const part of request) parts.push(part);
    const keys = [
      ...Buffer.concat(parts)
        .toString()
        .matchAll(/<Key>([^<]+)<\/Key>/g),
    ].map((match) => match[1]!);
    await answers.work();
    if (keys.some((key) => key.startsWith(`evidence/${refused}/`)))
      return response
        .writeHead(403, { "content-type": "application/xml" })
        .end("<Error><Code>AccessDenied</Code></Error>");
    response
      .writeHead(200, { "content-type": "application/xml" })
      .end(
        `<DeleteResult>${keys.map((key) => `<Deleted><Key>${key}</Key></Deleted>`).join("")}</DeleteResult>`,
      );
  });
  await new Promise<void>((ready) => storage.listen(0, "127.0.0.1", ready));
  Object.assign(process.env, {
    AWS_REGION: "us-east-1",
    AWS_ACCESS_KEY_ID: "local-test",
    AWS_SECRET_ACCESS_KEY: "local-test",
    S3_BUCKET: "lux-test",
    AWS_ENDPOINT_URL_S3: `http://127.0.0.1:${(storage.address() as AddressInfo).port}`,
  });
  const account = async (days = 90) => {
    const owner = person();
    const runId = await f.save(
      "run",
      {
        state: "completed",
        completedAt: new Date(Date.now() - days * 86400000).toISOString(),
      },
      owner,
    );
    await f.pool.query(
      `INSERT INTO lux_records(owner,kind,id,data)
       SELECT $1,'evidence',id,jsonb_build_object('id',id,'runId',$2::text,
         'blob',jsonb_build_object('key','evidence/'||$3||'/'||$2||'/'||id||'.json'))
       FROM (SELECT gen_random_uuid() AS id FROM generate_series(1,2)) x`,
      [owner, runId, digest(owner)],
    );
    return owner;
  };
  const left = async () =>
    Object.fromEntries(
      (
        await f.pool.query(
          "SELECT owner,count(*)::int AS n FROM lux_records WHERE kind='evidence' GROUP BY owner",
        )
      ).rows.map(({ owner, n }) => [owner, n]),
    );
  // The dispatcher holds one connection while it works.
  const held = await f.pool.connect();
  try {
    const accounts = [];
    for (let index = 0; index < 5; index++) accounts.push(await account());
    const recent = await account(1);
    await deleteExpiredEvidence(20, Date.now() - 1);
    assert.equal(requests, 0);
    refused = digest(accounts[1]!);
    answers.expect(3);
    const { deleted } = await deleteExpiredEvidence(20, Date.now() + 20000);
    assert.equal(answers.most, 3);
    assert.equal(requests, 5);
    assert.equal(deleted, 8);
    assert.deepEqual(await left(), { [accounts[1]!]: 2, [recent]: 2 });
    const { rows } = await f.pool.query(
      "SELECT deleted_objects::int AS deleted,failed_objects::int AS failed FROM lux_evidence_maintenance ORDER BY failed_objects",
    );
    assert.deepEqual(rows, [
      ...Array(4).fill({ deleted: 2, failed: 0 }),
      { deleted: 0, failed: 2 },
    ]);
  } finally {
    held.release();
    storage.close();
    await f.close();
  }
});
