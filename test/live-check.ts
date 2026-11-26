import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { createTarget } from "./target.ts";
import { until } from "../scripts/local.ts";

// Exercise the same authenticated API and account-owned model key as production.
const origin = process.env.LUX_LIVE_ORIGIN || "http://localhost:3100";
const url = new URL(origin);
assert(
  ["localhost", "127.0.0.1"].includes(url.hostname) &&
    url.protocol === "http:" &&
    url.origin === origin,
  "LUX_LIVE_ORIGIN must be the local Lux origin.",
);
const token = process.env.LUX_LOCAL_API_TOKEN;
assert(
  token?.startsWith("lux_"),
  "Create a local Lux API token with read, write, run, and cleanup scopes. Set LUX_LOCAL_API_TOKEN in .env.local.",
);
async function request(path: string, method = "GET", body?: unknown) {
  const idempotencyKey = method === "POST" ? randomUUID() : undefined;
  const response = await fetch(`${origin}/api/v1${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(30000),
  });
  const result = await response.json();
  assert(
    response.ok,
    `${method} ${path} failed (${response.status}): ${result.error || "Request failed"}`,
  );
  return result;
}
const state = await request("/state");
assert(
  state.localTargets && state.openaiKey?.validated,
  "Start local Lux and save your own OpenAI key in account settings first.",
);
const target = await createTarget();
let testId: string | undefined;
try {
  for (const correct of [false, true]) {
    const path = correct ? "/api/correct/login" : "/api/login";
    const test = await request("/tests", "POST", {
      name: correct ? "Correct login response" : "Known login defect",
      project: {
        origin: target.origin,
        allowLocal: true,
        notes: "Invalid credentials must return HTTP 401.",
      },
    });
    testId = test.id;
    const agent = await request("/agents", "POST", {
      projectId: test.project.id,
      name: test.name,
      model: "gpt-6-luna",
      execution: "local_worker",
      mode: "first",
      task: correct
        ? "Send invalid credentials to /api/correct/login. Invalid credentials must return HTTP 401. Expected validation is not a bug. Record coverage and finish the required passes."
        : "Use the browser at /login to submit invalid credentials. Invalid credentials must return HTTP 401. Record coverage and verify any defect independently through POST /api/login.",
      maxActions: 40,
      maxMinutes: 5,
      intervalMinutes: 0,
      rules: [
        { path, methods: ["POST"], effect: "session" },
        ...(correct ? [] : [{ path: "/login", methods: ["GET"] }]),
      ],
    });
    const run = await request(`/agents/${agent.id}/runs`, "POST", {});
    assert.equal(run.model, "gpt-6-luna");
    assert.equal(run.execution, "local_worker");
    let report;
    await until(
      async () => {
        report = await request(`/runs/${run.id}`);
        return ["completed", "stopped", "blocked", "failed", "paused"].includes(
          report.run.state,
        );
      },
      360000,
      "The live run did not finish within six minutes.",
    );
    report = await request(`/runs/${run.id}/export`);
    await mkdir("test-results", { recursive: true });
    await writeFile(
      `test-results/live-${correct ? "correct" : "defect"}.json`,
      JSON.stringify(report, null, 2),
      { mode: 0o600 },
    );
    assert.equal(
      report.run.state,
      "completed",
      report.run.error || report.run.stopReason,
    );
    assert.equal(
      report.findings.filter(
        (finding: { status: string }) => finding.status === "confirmed",
      ).length,
      correct ? 0 : 1,
    );
    if (!correct)
      assert(
        report.evidence.some(
          (evidence: { kind: string }) => evidence.kind === "browser_network",
        ),
      );
    await until(
      async () =>
        (await request(`/tests/${testId}/cleanup`, "POST", {})).cleanupComplete,
      120000,
      "Cleanup is still pending. Keep local Lux running and inspect the test report.",
    );
    testId = undefined;
  }
  console.log(
    "Live local acceptance passed: authenticated production API, known defect confirmed, correct behavior accepted, and cleanup verified.",
  );
} finally {
  if (testId)
    await request(`/tests/${testId}/cleanup`, "POST", {}).catch(() =>
      console.error(`Cleanup remains pending for test ${testId}.`),
    );
  await target.close();
}
