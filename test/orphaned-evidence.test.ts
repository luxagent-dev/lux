// Failures: SQL rollback or a process crash removes the only object reference;
// cleanup deletes another run/account or evidence still inside retention;
// a partial delete skips failed objects; pagination or restart loses progress;
// a storage outage loops, advances the cursor, or exceeds the deadline.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { digest } from "../src/secrets.ts";
import * as retention from "../src/evidence-retention.ts";
import {
  operationalHealth,
  recordReconciliation,
} from "../src/operation-backlog.ts";
import { reportOperationalHeartbeat } from "../src/monitoring.ts";

test(
  "retention discovers rolled-back uploads and resumes bounded prefix cleanup",
  { timeout: 30000 },
  async () => {
    const db = await performanceDatabase();
    process.env.DATABASE_URL = db.url;
    process.env.AWS_REGION = "us-east-1";
    process.env.S3_BUCKET = "lux-test";
    process.env.AWS_ACCESS_KEY_ID = "local";
    process.env.AWS_SECRET_ACCESS_KEY = "local";
    const objects = new Map<string, Buffer>();
    let failDelete = false,
      failList = false,
      slow = false,
      lists = 0,
      deletes = 0;
    const alerts: unknown[] = [];
    let healthyPings = 0;
    const server = createServer(async (req, res) => {
      const url = new URL(req.url!, "http://local");
      if (url.pathname === "/failure") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        alerts.push(JSON.parse(Buffer.concat(chunks).toString()));
        return res.writeHead(200).end("OK");
      }
      if (url.pathname === "/heartbeat") {
        healthyPings++;
        return res.writeHead(200).end("OK");
      }
      const key = url.pathname.slice("/lux-test/".length);
      if (req.method === "PUT") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        objects.set(key, Buffer.concat(chunks));
        res.writeHead(200, { ETag: '"fixture"' }).end();
      } else if (
        req.method === "GET" &&
        url.searchParams.get("list-type") === "2"
      ) {
        lists++;
        if (failList)
          return res
            .writeHead(403, { "Content-Type": "application/xml" })
            .end("<Error><Code>AccessDenied</Code></Error>");
        if (slow) await new Promise((r) => setTimeout(r, 500));
        const prefix = url.searchParams.get("prefix")!;
        const after = url.searchParams.get("continuation-token") || "";
        const keys = [...objects.keys()]
          .filter((k) => k.startsWith(prefix) && k > after)
          .sort();
        const max = Number(url.searchParams.get("max-keys"));
        assert(max > 0 && max <= 100);
        const page = keys.slice(0, max);
        const more = keys.length > max;
        res
          .writeHead(200, { "Content-Type": "application/xml" })
          .end(
            `<ListBucketResult><IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${page.at(-1)}</NextContinuationToken>` : ""}${page.map((k) => `<Contents><Key>${k}</Key></Contents>`).join("")}</ListBucketResult>`,
          );
      } else if (req.method === "POST" && url.searchParams.has("delete")) {
        deletes++;
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        const keys = [
          ...Buffer.concat(chunks)
            .toString()
            .matchAll(/<Key>([^<]+)<\/Key>/g),
        ].map((m) => m[1]!);
        assert(keys.length <= 100);
        const failed = failDelete ? keys[0] : undefined;
        for (const item of keys) if (item !== failed) objects.delete(item);
        res.writeHead(200, { "Content-Type": "application/xml" }).end(
          `<DeleteResult>${keys
            .filter((k) => k !== failed)
            .map((k) => `<Deleted><Key>${k}</Key></Deleted>`)
            .join(
              "",
            )}${failed ? `<Error><Key>${failed}</Key><Code>AccessDenied</Code></Error>` : ""}</DeleteResult>`,
        );
      } else res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    process.env.AWS_ENDPOINT_URL_S3 = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const pool = database();
    const store = new PostgresStore("alice", pool);
    const runId = randomUUID();
    const otherRun = randomUUID();
    const prefix = `evidence/${digest(store.owner)}/${runId}/`;
    const seed = async (owner: string, id: string, state = "completed") =>
      pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
        [
          owner,
          id,
          {
            id,
            state,
            completedAt: new Date().toISOString(),
            createdAt: new Date().toISOString(),
          },
        ],
      );
    try {
      await seed(store.owner, runId);
      await seed("bob", otherRun);
      await pool.query(
        "UPDATE lux_records SET data=data || jsonb_build_object('completedAt',(now()-interval '35 days')::text) WHERE owner='bob' AND id=$1",
        [otherRun],
      );
      await pool.query(
        "INSERT INTO lux_evidence_retention(owner,days) VALUES('bob',180)",
      );
      await assert.rejects(
        store.transaction(async () => {
          await store.insert("evidence", {
            runId,
            kind: "http",
            phase: "explore",
            action: { method: "GET" },
            observation: { body: "Private fixture" },
            contextId: "audit",
          });
          throw new Error("Rollback uploaded object");
        }),
        /Rollback uploaded/,
      );
      assert.equal((await store.forRun("evidence", runId, false)).length, 0);
      assert.equal(objects.size, 1);
      const protectedKey = `evidence/${digest("bob")}/${otherRun}/${randomUUID()}.json`;
      objects.set(protectedKey, Buffer.from("Other account"));
      const sweep = (limit = 2, deadline = Date.now() + 5000) =>
        retention.sweepExpiredEvidence(limit, deadline);
      assert.equal(await sweep(), 0);
      assert.equal(lists, 0, "Fresh runs must not list or delete objects");
      await recordReconciliation(store, "completed");
      await store.query(
        "UPDATE lux_records SET data=data || jsonb_build_object('completedAt',(now()-interval '30 days 12 hours')::text) WHERE owner=$1 AND id=$2",
        [store.owner, runId],
      );
      const withinGrace = await operationalHealth(store);
      assert.equal(withinGrace.status, "healthy");
      assert.equal(
        withinGrace.backlogs.find((s) => s.stage === "evidence_sweep")?.pending,
        1,
      );
      assert.equal(
        withinGrace.backlogs.find((s) => s.stage === "evidence_sweep")?.overdue,
        0,
      );
      await store.query(
        "UPDATE lux_records SET data=data || '{\"completedAt\":\"2000-01-01T00:00:00Z\"}'::jsonb WHERE owner=$1 AND kind='run' AND id=$2",
        [store.owner, runId],
      );
      for (let i = 0; i < 4; i++)
        objects.set(
          `${prefix}${randomUUID()}.json`,
          Buffer.from("Crash orphan"),
        );
      // No evidence rows exist. The prefix sweep must still be visible before
      // its first attempt and stay overdue after cron succeeds or S3 rejects it.
      await recordReconciliation(store, "completed");
      const unswept = await operationalHealth(store);
      assert.equal(unswept.status, "degraded");
      const prefixBacklog = unswept.backlogs.find(
        (s) => s.stage === "evidence_sweep",
      );
      assert.equal(prefixBacklog?.pending, 1);
      assert.equal(prefixBacklog?.overdue, 1);
      assert.equal(prefixBacklog?.samples[0]?.runId, runId);
      failList = true;
      assert.equal(await sweep(), 0);
      await recordReconciliation(store, "completed");
      const denied = await operationalHealth(store);
      assert.equal(denied.status, "degraded");
      assert.equal(
        denied.backlogs.find((s) => s.stage === "evidence_sweep")?.overdue,
        1,
      );
      const monitor = {
        success: process.env.AWS_ENDPOINT_URL_S3 + "/heartbeat",
        failure: process.env.AWS_ENDPOINT_URL_S3 + "/failure",
      };
      assert.equal(await reportOperationalHeartbeat(denied, monitor), "sent");
      assert.equal(healthyPings, 0);
      assert.equal(alerts.length, 1);
      assert(
        (alerts[0] as { backlogs: { stage: string }[] }).backlogs.some(
          (s) => s.stage === "evidence_sweep",
        ),
      );
      failList = false;
      await pool.query(
        "UPDATE lux_evidence_sweeps SET attempted_at=now()-interval '2 minutes'",
      );
      failDelete = true;
      assert.equal(await sweep(), 1);
      const progress = (
        await pool.query(
          "SELECT cursor,completed_at FROM lux_evidence_sweeps WHERE owner=$1 AND run_id=$2",
          [store.owner, runId],
        )
      ).rows[0];
      assert.equal(progress.cursor, null);
      assert.equal(progress.completed_at, null);
      assert.equal((await operationalHealth(store)).status, "degraded");
      failDelete = false;
      const retry = () =>
        pool.query(
          "UPDATE lux_evidence_sweeps SET attempted_at=now()-interval '2 minutes'",
        );
      for (let i = 0; i < 4; i++) {
        await retry();
        await sweep();
      }
      assert.equal(
        [...objects.keys()].filter((k) => k.startsWith(prefix)).length,
        0,
      );
      assert(objects.has(protectedKey));
      assert(
        (
          await pool.query(
            "SELECT completed_at FROM lux_evidence_sweeps WHERE run_id=$1",
            [runId],
          )
        ).rows[0].completed_at,
      );
      const recovered = await operationalHealth(store);
      assert.equal(recovered.status, "healthy");
      assert.equal(
        recovered.backlogs.find((s) => s.stage === "evidence_sweep")?.pending,
        0,
      );
      assert.equal(
        await reportOperationalHeartbeat(recovered, monitor),
        "sent",
      );
      assert.equal(healthyPings, 1);
      const before = lists;
      await sweep(2, Date.now() - 1);
      assert.equal(lists, before);
      await seed("alice", randomUUID());
      // A new expired scope tests a slow storage request without revisiting a completed sweep.
      const slowRun = randomUUID();
      await seed("alice", slowRun);
      await pool.query(
        'UPDATE lux_records SET data=data || \'{"completedAt":"2000-01-01T00:00:00Z"}\'::jsonb WHERE id=$1',
        [slowRun],
      );
      slow = true;
      const began = Date.now();
      await sweep(2, Date.now() + 100);
      assert(Date.now() - began < 1000);
      slow = false;
      assert.equal(
        (
          await pool.query(
            "SELECT completed_at FROM lux_evidence_sweeps WHERE run_id=$1",
            [slowRun],
          )
        ).rows[0].completed_at,
        null,
      );
      await mkdir("test-results", { recursive: true });
      await writeFile(
        "test-results/orphaned-evidence.json",
        JSON.stringify(
          {
            command: "node --test test/orphaned-evidence.test.ts",
            rollbackOrphanDeleted: true,
            crashOrphansDeleted: 4,
            otherAccountPreserved: true,
            partialDeleteResumed: true,
            paginationResumed: true,
            slowRequestBounded: true,
            unswept,
            withinGrace,
            denied,
            recovered,
            failureSignals: alerts.length,
            healthyPings,
            lists,
            deletes,
          },
          null,
          2,
        ),
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      await pool.end();
      await db.close();
    }
  },
);
