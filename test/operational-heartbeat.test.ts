// The external monitor owns missing-ping detection and incident deduplication.
// This HTTP test checks the exact success/failure signals, bounded diagnostics,
// rejected acknowledgements, redirects, deadlines, and recovery signal.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import {
  heartbeatProblem,
  monitoringSetup,
  reportOperationalHeartbeat,
} from "../src/monitoring.ts";

test("operational heartbeat withholds false success and reports recovery", async () => {
  const calls: { method: string; path: string; body: string }[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    calls.push({ method: req.method!, path: req.url!, body });
    if (req.url === "/redirect")
      return res
        .writeHead(302, { location: "http://127.0.0.1:1/private-token" })
        .end();
    if (req.url === "/bad-ack")
      return res
        .writeHead(200, { "Ping-Body-Limit": "100000" })
        .end("OK (not found)");
    if (req.url === "/slow") {
      const timer = setTimeout(() => res.writeHead(200).end("OK"), 3000);
      res.once("close", () => clearTimeout(timer));
      return;
    }
    return res.writeHead(200).end("OK");
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const healthy = {
    status: "healthy" as const,
    reconciliation: {
      lastStartedAt: new Date().toISOString(),
      lastCompletedAt: new Date().toISOString(),
      failures: 0,
    },
    backlogs: [],
  };
  const degraded = {
    ...healthy,
    status: "degraded" as const,
    privatePassword: "must-not-appear",
    backlogs: [
      {
        stage: "stop_cleanup",
        pending: 1,
        overdue: 1,
        oldestAgeSeconds: 600,
        samples: Array.from({ length: 100 }, () => ({
          runId: "11111111-1111-4111-8111-111111111111",
          attemptId: "22222222-2222-4222-8222-222222222222",
          failures: 3,
          privatePassword: "must-not-appear",
        })),
      },
    ],
  };
  try {
    assert.equal(
      await reportOperationalHeartbeat(healthy, {
        success: undefined,
        failure: undefined,
      }),
      "disabled",
    );
    assert.equal(
      await reportOperationalHeartbeat(healthy, {
        failure: origin + "/failure",
      }),
      "invalid",
      "A failure-only monitor cannot report recovery",
    );
    assert.equal(calls.length, 0);
    assert.equal(
      await reportOperationalHeartbeat(healthy, {
        success: origin + "/success",
      }),
      "sent",
    );
    assert.equal(
      await reportOperationalHeartbeat(degraded, {
        success: origin + "/success",
      }),
      "withheld",
    );
    assert.equal(
      calls.length,
      1,
      "A stalled backlog cannot emit a healthy ping",
    );
    assert.equal(
      await reportOperationalHeartbeat(degraded, {
        success: origin + "/success",
        failure: origin + "/failure",
      }),
      "sent",
    );
    assert.equal(calls[1]!.method, "POST");
    assert.equal(calls[1]!.path, "/failure");
    const payload = JSON.parse(calls[1]!.body);
    assert.equal(payload.status, "degraded");
    assert.equal(payload.backlogs[0].stage, "stop_cleanup");
    assert.equal(payload.backlogs[0].samples.length, 3);
    assert(!calls[1]!.body.includes("must-not-appear"));
    assert(Buffer.byteLength(calls[1]!.body) <= 8192);
    // Adding a stage must not silently truncate another overdue queue.
    const stages = [
      "queued",
      "run_reconciliation",
      "stop_cleanup",
      "schedule",
      "notification",
      "retention",
      "deleted_account",
      "evidence_sweep",
    ];
    assert.equal(
      await reportOperationalHeartbeat(
        {
          ...degraded,
          backlogs: stages.map((stage) => ({
            ...degraded.backlogs[0]!,
            stage,
          })),
        },
        { success: origin + "/success", failure: origin + "/failure" },
      ),
      "sent",
    );
    const completeSignal = JSON.parse(calls.at(-1)!.body);
    assert.deepEqual(
      completeSignal.backlogs.map((item: { stage: string }) => item.stage),
      stages,
    );
    assert(Buffer.byteLength(calls.at(-1)!.body) <= 8192);
    assert.equal(
      await reportOperationalHeartbeat(healthy, {
        success: origin + "/redirect",
      }),
      "failed",
    );
    assert.equal(
      await reportOperationalHeartbeat(healthy, {
        success: origin + "/bad-ack",
      }),
      "failed",
    );
    assert.equal(
      await reportOperationalHeartbeat(healthy, {
        success: "http://untrusted.example.test/token",
      }),
      "invalid",
    );
    const started = performance.now();
    assert.equal(
      await reportOperationalHeartbeat(healthy, { success: origin + "/slow" }),
      "failed",
    );
    const deadlineMs = performance.now() - started;
    assert(deadlineMs < 2500);
    assert.equal(
      await reportOperationalHeartbeat(healthy, {
        success: origin + "/success",
      }),
      "sent",
    );
    assert.equal(calls.at(-1)!.method, "GET");
    await mkdir("test-results/queue/readiness/f08-monitor", {
      recursive: true,
    });
    await writeFile(
      "test-results/queue/readiness/f08-monitor/http.json",
      JSON.stringify(
        {
          passed: true,
          deadlineMs,
          requests: calls.map(({ method, path, body }) => ({
            method,
            path,
            bytes: Buffer.byteLength(body),
          })),
          scope:
            "Local HTTP transport; external notification receipt remains a separate live drill",
        },
        null,
        2,
      ),
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("a production cron without a heartbeat monitor is reported", () => {
  assert.deepEqual(monitoringSetup({}), {
    heartbeat: "missing",
    failureAlerts: "missing",
    logSearch: "missing",
  });
  assert.deepEqual(
    monitoringSetup({ LUX_CRON_HEARTBEAT_URL: "https://hc-ping.com/check" }),
    { heartbeat: "configured", failureAlerts: "missing", logSearch: "missing" },
  );
  assert.match(
    heartbeatProblem("disabled", { VERCEL_ENV: "production" })!,
    /LUX_CRON_HEARTBEAT_URL/,
  );
  assert.equal(
    heartbeatProblem("disabled", { VERCEL_ENV: "preview" }),
    undefined,
  );
  assert.equal(heartbeatProblem("disabled", {}), undefined);
  for (const result of ["failed", "invalid"] as const)
    assert.equal(
      heartbeatProblem(result, {}),
      "Operational heartbeat could not be delivered.",
    );
  for (const result of ["sent", "withheld"] as const)
    assert.equal(
      heartbeatProblem(result, { VERCEL_ENV: "production" }),
      undefined,
    );
});
