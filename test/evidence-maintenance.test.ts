import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { database } from "../src/postgres.ts";
import { digest } from "../src/secrets.ts";
import { deleteExpiredEvidence } from "../src/evidence-retention.ts";

test(
  "expired evidence drains fairly within request and time budgets",
  { skip: !process.env.LUX_TEST_DATABASE_URL, timeout: 60000 },
  async (t) => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_/);
    const admin = new Pool({ connectionString: url.toString() });
    const schema = `maintenance_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    url.searchParams.set("options", `-c search_path=${schema}`);
    process.env.DATABASE_URL = url.toString();
    process.env.AWS_REGION = "us-east-1";
    process.env.AWS_ACCESS_KEY_ID = "local-test";
    process.env.AWS_SECRET_ACCESS_KEY = "local-test";
    process.env.S3_BUCKET = "lux-test";
    const pool = database();
    const failures: any[] = [];
    t.mock.method(console, "error", (line: unknown) => {
      if (typeof line === "string" && line.startsWith("{")) {
        const event = JSON.parse(line);
        if (
          event.message === "Evidence storage deletion needs another attempt."
        )
          failures.push(event);
      }
    });
    let requests = 0,
      delayMs = 0;
    let partial = false;
    const failedPrefix = `evidence/${digest("test:failed")}/`;
    const storage = createServer(async (request, response) => {
      // Dispatch pacing saves small records in the same bucket on every
      // database write; they are not evidence.
      if (request.url?.includes("/evidence/__operations__/")) {
        for await (const _ of request);
        return request.method === "PUT"
          ? response.writeHead(200, { ETag: '"fixture"' }).end()
          : response.writeHead(404).end();
      }
      assert.equal(request.method, "POST");
      requests++;
      const parts: Buffer[] = [];
      for await (const part of request) parts.push(part);
      const body = Buffer.concat(parts).toString();
      const keys = [...body.matchAll(/<Key>([^<]+)<\/Key>/g)].map(
        (match) => match[1]!,
      );
      assert(keys.length > 0 && keys.length <= 100);
      if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (keys.some((key) => key.startsWith(failedPrefix)))
        return response
          .writeHead(403, {
            "content-type": "application/xml",
            "x-amz-request-id": "fixture-storage-failure",
          })
          .end(
            "<Error><Code>AccessDenied</Code><Message>Storage deletion denied by injected policy</Message><RequestId>fixture-storage-failure</RequestId></Error>",
          );
      response.writeHead(200, { "content-type": "application/xml" });
      response.end(
        `<DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${keys.map((key, index) => (partial && index === 0 ? `<Error><Key>${key}</Key><Code>AccessDenied</Code><Message>Injected partial rejection</Message></Error>` : `<Deleted><Key>${key}</Key></Deleted>`)).join("")}</DeleteResult>`,
      );
    });
    await new Promise<void>((resolve) =>
      storage.listen(0, "127.0.0.1", resolve),
    );
    const address = storage.address();
    assert(address && typeof address !== "string");
    process.env.AWS_ENDPOINT_URL_S3 = `http://127.0.0.1:${address.port}`;
    try {
      await migrate(pool);
      const seed = async (owner: string, count: number) => {
        const runId = randomUUID();
        await pool.query(
          "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
          [
            owner,
            runId,
            JSON.stringify({
              id: runId,
              state: "completed",
              completedAt: new Date(Date.now() - 90 * 86400000).toISOString(),
            }),
          ],
        );
        await pool.query(
          `INSERT INTO lux_records(owner,kind,id,data) SELECT $1,'evidence',id,jsonb_build_object('id',id,'runId',$2::text,'blob',jsonb_build_object('key','evidence/'||$3||'/'||$2||'/'||id||'.json')) FROM (SELECT gen_random_uuid() id FROM generate_series(1,$4)) x`,
          [owner, runId, digest(owner), count],
        );
      };
      // Even a run without blobs must lose its publication, pending work and
      // decisions when its evidence expires. Long retention keeps all three.
      for (const owner of ["test:expired", "test:long-retention"]) {
        await seed(owner, 0);
        const source = (
          await pool.query(
            "SELECT id FROM lux_records WHERE owner=$1 AND kind='run'",
            [owner],
          )
        ).rows[0].id;
        const finding = randomUUID(),
          fix = randomUUID();
        await pool.query(
          "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'finding',$2,$3),($1,'run',$4,$5)",
          [owner, finding, { runId: source }, fix, { state: "running" }],
        );
        const pull = (
          await pool.query(
            "INSERT INTO lux_outcome_pulls(owner,repository,number,context,discovery,fix) VALUES($1,'example/project',1,'unknown','lux','lux') RETURNING id",
            [owner],
          )
        ).rows[0].id;
        await pool.query(
          "INSERT INTO lux_outcome_publications(owner,pull_id,run_id,finding_id,discovery_run_id,revision,commit_sha) VALUES($1,$2,$3,$4,$5,1,$6)",
          [owner, pull, fix, finding, source, "a".repeat(40)],
        );
        await pool.query(
          "INSERT INTO lux_outcome_decisions(pull_id,evidence,kind) VALUES($1,'event:1','closed')",
          [pull],
        );
      }
      await seed("test:failed", 300);
      await seed("test:healthy", 10050);
      await seed("test:long-retention", 1);
      await pool.query(
        "INSERT INTO lux_evidence_retention(owner,days) VALUES('test:long-retention',180)",
      );
      await seed("test:active", 1);
      await pool.query(
        "UPDATE lux_records SET data=data || '{\"state\":\"running\"}'::jsonb WHERE owner='test:active' AND kind='run'",
      );
      const before = requests;
      const { deleted: first } = await deleteExpiredEvidence(
        20,
        Date.now() + 5000,
      );
      assert(
        first > 0,
        "An unavailable account must not starve another account",
      );
      assert(
        requests - before <= 20,
        "SDK retries must fit the request allowance",
      );
      assert.equal(failures.length, 1);
      assert.equal(failures[0].owner, "test:failed");
      assert.match(failures[0].runId, /^[a-f0-9-]{36}$/);
      assert.equal(failures[0].error.name, "AccessDenied");
      assert.equal(
        failures[0].error.message,
        "Storage deletion denied by injected policy",
      );
      assert(failures[0].error.stack.includes("AccessDenied"));
      assert.equal(failures[0].detail.storageStatus, 403);
      assert.equal(
        failures[0].detail.storageRequestId,
        "fixture-storage-failure",
      );
      assert(failures[0].detail.evidenceIds.length > 0);
      let invocations = 1,
        deleted = first;
      const started = performance.now();
      while (deleted < 10050 && invocations < 150) {
        deleted += (await deleteExpiredEvidence(100, Date.now() + 5000))
          .deleted;
        invocations++;
      }
      assert.equal(deleted, 10050);
      const elapsedMs = performance.now() - started;
      assert.equal(
        (
          await pool.query(
            "SELECT count(*)::int n FROM lux_records WHERE owner='test:healthy' AND kind='evidence'",
          )
        ).rows[0].n,
        0,
      );
      assert.equal(
        (
          await pool.query(
            "SELECT count(*)::int n FROM lux_records WHERE owner='test:failed' AND kind='evidence'",
          )
        ).rows[0].n,
        300,
      );
      for (const owner of ["test:long-retention", "test:active"])
        assert.equal(
          (
            await pool.query(
              "SELECT count(*)::int n FROM lux_records WHERE owner=$1 AND kind='evidence'",
              [owner],
            )
          ).rows[0].n,
          1,
        );
      for (const table of ["lux_outcome_pulls", "lux_outcome_publications"])
        assert.deepEqual(
          (await pool.query(`SELECT owner FROM ${table}`)).rows,
          [{ owner: "test:long-retention" }],
        );
      assert.equal(
        (await pool.query("SELECT FROM lux_outcome_decisions")).rowCount,
        1,
      );
      await seed("test:partial", 2);
      partial = true;
      assert.equal(
        (await deleteExpiredEvidence(20, Date.now() + 5000)).deleted,
        1,
      );
      const partialFailure = failures.find(
        (event) => event.owner === "test:partial",
      );
      assert.equal(partialFailure.detail.rejected[0].code, "AccessDenied");
      assert.equal(partialFailure.detail.rejected.length, 1);
      assert.equal(
        (
          await pool.query(
            "SELECT count(*)::int n FROM lux_records WHERE owner='test:partial' AND kind='evidence'",
          )
        ).rows[0].n,
        1,
      );
      partial = false;
      await pool.query(
        "UPDATE lux_records SET evidence_cleanup_attempted_at=NULL WHERE owner='test:partial' AND kind='evidence'",
      );
      assert.equal(
        (await deleteExpiredEvidence(20, Date.now() + 5000)).deleted,
        1,
      );
      await pool.query(
        "UPDATE lux_records SET evidence_cleanup_attempted_at=NULL WHERE kind='evidence'",
      );
      delayMs = 2000;
      const requestStart = requests,
        deadlineStart = performance.now();
      await deleteExpiredEvidence(100, Date.now() + 100);
      const boundedMs = performance.now() - deadlineStart;
      assert(
        boundedMs < 1000,
        `Expired maintenance deadline took ${boundedMs}ms`,
      );
      assert(requests - requestStart <= 1);
      await assert.rejects(deleteExpiredEvidence(1000000, Date.now() + 5000));
      await mkdir("test-results/readiness-f05", { recursive: true });
      await writeFile(
        "test-results/readiness-f05/receipt.json",
        JSON.stringify(
          {
            passed: true,
            workloadEvidencePerDay: 10000,
            deleted,
            failedAccountRetained: 300,
            customRetentionRetained: 1,
            activeRunEvidenceRetained: 1,
            deletionFailure: failures[0],
            partialFailure,
            invocations,
            elapsedMs,
            boundedDeadlineMs: boundedMs,
            maxRequestsPerInvocation: 100,
            liveStorageCharges: 0,
            s3DeleteRequestPriceUsd: 0,
            pricingSource: "https://aws.amazon.com/s3/pricing/",
            pricingVerifiedAt: "2026-11-28",
            pricingScope:
              "Amazon S3 Standard delete requests; database, compute, and telemetry charges are not measured here",
            environment:
              "Disposable PostgreSQL and local S3 HTTP fixture; deployed throughput unmeasured",
          },
          null,
          2,
        ),
      );
    } finally {
      storage.closeAllConnections();
      await new Promise<void>((resolve) => storage.close(() => resolve()));
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);
