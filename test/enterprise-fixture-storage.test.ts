// Failure: a test on the shared company fixture saves evidence to the real
// bucket that the shell, or a machine's own settings, points to.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { putEvidence, readEvidence } from "../src/evidence-bucket.ts";
import { enterpriseFixture } from "./enterprise-fixture.ts";

test(
  "the company fixture keeps evidence on this machine",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    Object.assign(process.env, {
      AWS_ENDPOINT_URL_S3: "https://storage.example.invalid",
      AWS_PROFILE: "production",
      AWS_ACCESS_KEY_ID: "real",
      AWS_SECRET_ACCESS_KEY: "real",
      AWS_SESSION_TOKEN: "real",
      S3_BUCKET: "real",
    });
    const f = await enterpriseFixture("fixture-storage");
    t.after(() => f.close());
    const endpoint = new URL(process.env.AWS_ENDPOINT_URL_S3!);
    assert.equal(endpoint.hostname, "127.0.0.1");
    for (const name of ["AWS_PROFILE", "AWS_SESSION_TOKEN"])
      assert.equal(process.env[name], undefined);
    assert.notEqual(process.env.AWS_ACCESS_KEY_ID, "real");
    assert.notEqual(process.env.S3_BUCKET, "real");

    const owner = "clerk:user_" + randomUUID();
    const evidence = {
      id: randomUUID(),
      runId: randomUUID(),
      createdAt: new Date().toISOString(),
      kind: "agent_report",
    } as unknown as Parameters<typeof putEvidence>[1];
    const { key, hash } = await putEvidence(owner, evidence);
    assert.deepEqual(
      await readEvidence(owner, evidence.runId, evidence.id, key, hash),
      evidence,
    );
  },
);
