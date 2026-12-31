// Failures: a worker's report downloads the saved screenshots and page text of
// every record it names, only to check whose they are; a record of another run
// or account, a model step, a missing or an expired record is accepted; a long
// step accepts a part of another step.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { S3Client } from "@aws-sdk/client-s3";
import { enterpriseStorage } from "./enterprise-storage.ts";
import { performanceDatabase } from "./performance-database.ts";
import type { Evidence } from "../src/domain.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { workerAPI } from "../src/worker-api.ts";

test(
  "a worker's report checks whose evidence it names without downloading it",
  { timeout: 120000 },
  async (t) => {
    const db = await performanceDatabase();
    const storage = await enterpriseStorage();
    process.env.DATABASE_URL = db.url;
    process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    const pool = database();
    const store = new PostgresStore(`clerk:user_${randomUUID()}`, pool);
    const projectId = randomUUID();
    const token = randomBytes(32).toString("hex");
    try {
      const addRun = async (owner = store.owner) => {
        const id = randomUUID();
        await db.pool.query(
          "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
          [
            owner,
            id,
            {
              id,
              createdAt: new Date().toISOString(),
              state: "running",
              phase: "explore",
              snapshot: { project: { id: projectId }, agent: {} },
            },
          ],
        );
        return id;
      };
      const run = await addRun();
      await db.pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'project',$2,$3)",
        [store.owner, projectId, { id: projectId, name: "Shop" }],
      );
      await db.pool.query(
        "INSERT INTO lux_jobs(run_id,owner,token_hash,token_box,attempt_id,state,expires_at) VALUES($1,$2,$3,'unused',$4,'active',now()+interval '1 hour')",
        [
          run,
          store.owner,
          createHash("sha256").update(token).digest("hex"),
          randomUUID(),
        ],
      );
      const step = (runId: string, spanId: string, more = {}) => ({
        traceId: runId.replaceAll("-", ""),
        spanId,
        source: `step:${randomUUID()}`,
        type: "message" as const,
        name: "Step",
        status: "completed",
        timing: "observed" as const,
        ...more,
      });
      const save = async (
        runId: string,
        data: Partial<Evidence> = {},
        saver = store,
      ) =>
        (
          await saver.insert("evidence", {
            runId,
            kind: "http",
            phase: "explore",
            contextId: randomUUID(),
            action: { method: "GET" },
            observation: { url: "https://shop.test/", body: "x".repeat(5000) },
            ...data,
          })
        ).id;
      const insert = async (kind: string, data: Record<string, unknown>) =>
        (
          await workerAPI(
            new Request("https://lux.test/api/worker/store", {
              method: "POST",
              headers: {
                "content-type": "application/json",
                authorization: `Bearer ${token}`,
              },
              body: JSON.stringify({
                runId: run,
                requestId: randomUUID(),
                method: "insert",
                args: [kind, data],
              }),
            }),
            "store",
          )
        ).json();
      const report = (evidenceIds: string[]) =>
        insert("finding", {
          runId: run,
          projectId,
          status: "candidate",
          title: "Cart total is wrong",
          severity: "high",
          surface: "https://shop.test/",
          expected: "The total is right",
          actual: "The total is wrong",
          basis: "The page shows it",
          steps: "Open the cart",
          fingerprint: randomBytes(32).toString("hex"),
          evidenceIds,
          assertion: { field: "status", operator: "equals", value: 200 },
        });
      const span = "a".repeat(16);
      const longStep = (parts: string[]) =>
        insert("evidence", {
          runId: run,
          kind: "trace",
          phase: "explore",
          contextId: randomUUID(),
          action: {},
          observation: { body: "" },
          trace: step(run, span, { parts, payloadHash: "0".repeat(64) }),
        });
      const part = (runId: string, spanId: string) =>
        save(runId, {
          kind: "trace",
          trace: step(runId, spanId.replace("a", "b"), { fragmentOf: spanId }),
        });

      const own: string[] = [];
      for (let index = 0; index < 8; index++) own.push(await save(run));
      const parts: string[] = [];
      for (let index = 0; index < 5; index++) parts.push(await part(run, span));

      const downloads = t.mock.method(S3Client.prototype, "send");
      const downloaded = () =>
        downloads.mock.calls.filter(
          ({ arguments: [command] }) =>
            (command as object).constructor.name === "GetObjectCommand",
        ).length;
      const saved = (await report(own)).value;
      assert.deepEqual(saved.evidenceIds, own);
      assert.equal(downloaded(), 0);
      assert.deepEqual((await longStep(parts)).value.trace.parts, parts);
      assert.equal(downloaded(), 0);

      const other = await addRun();
      const stranger = new PostgresStore(`clerk:user_${randomUUID()}`, pool);
      const foreign = await addRun(stranger.owner);
      const elsewhere = await save(other);
      await assert.rejects(report([own[0]!, elsewhere]), /outside this run/);
      await assert.rejects(
        report([await save(foreign, {}, stranger)]),
        /evidence not found/,
      );
      await assert.rejects(report([randomUUID()]), /evidence not found/);
      await assert.rejects(report([parts[0]!]), /not test evidence/);
      await assert.rejects(
        longStep([await part(other, span)]),
        /outside this run/,
      );
      await assert.rejects(
        longStep([await part(run, "c".repeat(16))]),
        /Invalid trace content/,
      );
      await assert.rejects(longStep([own[0]!]), /Invalid trace content/);

      await db.pool.query(
        "INSERT INTO lux_evidence_retention(owner,days) VALUES($1,1) ON CONFLICT(owner) DO UPDATE SET days=1",
        [store.owner],
      );
      await db.pool.query(
        "UPDATE lux_records SET data=data || $2 WHERE id=$1",
        [run, { state: "completed", completedAt: "2026-01-01T00:00:00.000Z" }],
      );
      await assert.rejects(report([own[0]!]), /expired|not found|ended/i);
      assert.equal(downloaded(), 0);
    } finally {
      t.mock.restoreAll();
      await storage.close();
      await pool.end();
      await db.close();
    }
  },
);
