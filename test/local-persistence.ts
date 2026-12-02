import { migrate } from "../scripts/migrate.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { S3Client, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { putEvidence, readEvidence } from "../src/evidence-bucket.ts";
import { podman, localInstance } from "../src/podman.ts";
import { until } from "../scripts/local.ts";
import type { Evidence } from "../src/domain.ts";

assert.equal(process.env.LUX_RUNTIME, "local");
const url = process.env.LUX_TEST_DATABASE_URL!;
assert.match(new URL(url).pathname, /^\/lux_test_/);
const marker = randomUUID();
const evidence: Evidence = {
  id: randomUUID(),
  runId: randomUUID(),
  createdAt: new Date().toISOString(),
  phase: "explore",
  kind: "http",
  contextId: randomUUID(),
  action: { method: "GET" },
  observation: { status: 200, body: marker },
};
const owner = `persistence:${marker}`;
const blob = await putEvidence(owner, evidence);
let pool = new Pool({ connectionString: url, connectionTimeoutMillis: 1000 });
const s3 = new S3Client({
  region: process.env.AWS_REGION,
  forcePathStyle: true,
});
try {
  await migrate(pool);
  await pool.query(
    "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'evidence',$2,$3)",
    [owner, evidence.id, { ...evidence, observation: {}, blob }],
  );
  await pool.end();
  const services = [
    `${localInstance()}-database`,
    `${localInstance()}-evidence`,
  ];
  await podman(["stop", "--time", "10", ...services]);
  await podman(["start", ...services]);
  pool = new Pool({ connectionString: url, connectionTimeoutMillis: 1000 });
  await until(
    async () => {
      await pool.query("SELECT 1");
      return true;
    },
    30000,
    "Database did not restart.",
  );
  await until(
    async () =>
      (await fetch(`${process.env.AWS_ENDPOINT_URL_S3}/minio/health/ready`)).ok,
    30000,
    "Evidence storage did not restart.",
  );
  const record = (
    await pool.query("SELECT data FROM lux_records WHERE owner=$1 AND id=$2", [
      owner,
      evidence.id,
    ])
  ).rows[0].data;
  assert.deepEqual(record.blob, blob);
  assert.deepEqual(
    await readEvidence(owner, evidence.runId, evidence.id, blob.key, blob.hash),
    evidence,
  );
  console.log(
    "Local persistence passed: database records and encrypted evidence survive service restart.",
  );
} finally {
  await pool.query("DELETE FROM lux_records WHERE owner=$1", [owner]);
  await pool.end();
  await s3.send(
    new DeleteObjectCommand({ Bucket: process.env.S3_BUCKET, Key: blob.key }),
  );
  s3.destroy();
}
