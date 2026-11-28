// Failures: legacy scopes disappear during migration; credentials reach an
// unselected tool; replay is called deterministic; fabricated or incomplete
// checks mark a finding fixed; malformed reports succeed; cleanup loses results.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./sqlite-store.ts";
import { Runner } from "../src/runner.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import {
  nativeTask,
  nativePolicyError,
  nativeCheckReportSchema,
  saveNativeCheck,
} from "../src/native-execution.ts";

test("native tasks preserve assignment, scope and saved procedures without deterministic claims", async () => {
  const root = await mkdtemp(join(tmpdir(), "lux-native-"));
  const store = new Store(root);
  try {
    const project = store.insert(
      "project",
      projectSchema.parse({
        origin: "https://example.com",
        notes: "Save apartment numbers.",
      }),
    );
    const agent = store.insert(
      "agent",
      agentSchema.parse({
        projectId: project.id,
        task: "Check address saving.",
        additionalOrigins: ["https://login.example.com"],
        rules: [
          {
            path: "/addresses",
            methods: ["GET"],
            purpose: "test",
            effect: "resource",
          },
        ],
      }),
    );
    const run = await new Runner(store).startRun(agent.id);
    run.fixCheck = {
      findingId: "original",
      sourceRunId: "source",
      sourceContext: "verify",
      assertion: { field: "body", operator: "contains", value: "4B" },
      target: { kind: "http", url: "https://example.com/addresses" },
      steps: [
        {
          kind: "http",
          action: { url: "https://example.com/addresses", method: "GET" },
        },
      ],
    };
    const task = nativeTask(run);
    for (const text of [
      agent.task,
      project.notes!,
      "/addresses",
      "https://login.example.com",
      "4B",
    ])
      assert(task.includes(text));
    assert.match(task, /agent.*check|check.*agent/i);
    assert.throws(() =>
      nativeCheckReportSchema.parse({
        status: "fixed",
        expected: "",
        actual: "",
        steps: "",
        evidence: "",
        blockers: [],
      }),
    );
    const report = {
      status: "fixed",
      expected: "4B remains after reload",
      actual: "4B remains after two reloads",
      steps: "Save 4B and reload twice",
      evidence: "Both read responses contain 4B",
      blockers: [],
    };
    run.nativeCheck = {
      findingId: "original",
      sourceRunId: "source",
      surface: "https://example.com/addresses",
      expected: report.expected,
      actual: "Missing",
      steps: report.steps,
    };
    await assert.rejects(
      saveNativeCheck(
        store,
        run,
        JSON.stringify({
          ...report,
          expected: "A different, easier expectation",
        }),
        [],
      ),
      /saved expectation/,
    );
    const result = await saveNativeCheck(
      store,
      run,
      JSON.stringify(report),
      [],
    );
    assert.equal(result.status, "fixed");
    assert.equal((await store.get("run", run.id)).fixResult?.status, "fixed");
    assert.equal((await store.forRun("evidence", run.id)).length, 1);
    await saveNativeCheck(store, run, JSON.stringify(report), []);
    assert.equal((await store.forRun("evidence", run.id)).length, 1);
    assert.throws(() =>
      nativeCheckReportSchema.parse({
        ...report,
        status: "fixed",
        blockers: ["Could not log in"],
      }),
    );
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

import { AgentsAPI } from "../src/provider.ts";
test("native artifact downloads are bound to the completed session and turn and bounded by actual bytes", async (t) => {
  let wrongTurn = true;
  let oversized = false;
  t.mock.method(
    globalThis,
    "fetch",
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.url.endsWith("/content"))
        return new Response(oversized ? "x".repeat(30) : "verified");
      return Response.json({
        data: [
          {
            id: "artifact",
            session_id: "session",
            turn_id: wrongTurn ? "other" : "turn",
            path: "/workspace/outputs/check.txt",
            size_bytes: 8,
          },
        ],
        has_more: false,
      });
    },
  );
  const api = new AgentsAPI("sk-test-never-real");
  await assert.rejects(
    api.artifactFile("session", "turn", "/workspace/outputs/check.txt", 20),
  );
  wrongTurn = false;
  assert.equal(
    (
      await api.artifactFile(
        "session",
        "turn",
        "/workspace/outputs/check.txt",
        20,
      )
    ).toString(),
    "verified",
  );
  oversized = true;
  await assert.rejects(
    api.artifactFile("session", "turn", "/workspace/outputs/check.txt", 20),
  );
});

import { runCost } from "../src/costs.ts";
import type { PostgresStore } from "../src/postgres.ts";
import type { Run } from "../src/domain.ts";
test("native sandbox estimates include each allocation and saved fix checks", async () => {
  const store = {
    owner: "test",
    query: async (sql: string) => ({
      rows: sql.includes("FROM lux_reservations")
        ? [0, 1].map((i) => ({
            attempt_id: String(i),
            machine_id: null,
            machine_started_at: "2026-11-25T00:00:00Z",
            machine_stopped_at: "2026-11-25T00:01:00Z",
            worker_region: "openai",
            worker_size: "small",
            worker_nanos_per_second: 0,
            worker_estimated_usd_micros: 0,
            settled_at: "2026-11-25T00:01:00Z",
            charged_minutes: 1,
          }))
        : [],
    }),
  } as unknown as PostgresStore;
  const run = {
    id: "test",
    execution: "openai_hosted",
    state: "completed",
    snapshot: { agent: { mode: "vanilla", maxCostCents: 100 } },
    fixCheck: { findingId: "bug" },
  } as Run;
  assert.equal((await runCost(store, run)).sandbox.estimatedMicros, 60000);
});

import { screenshotSchema } from "../src/finding-report.ts";
test("retained PNG screenshots use the shared evidence image contract", () => {
  const data =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jS1QAAAAASUVORK5CYII=";
  assert.equal(
    screenshotSchema.parse({ mediaType: "image/png", data }).mediaType,
    "image/png",
  );
  assert.throws(() =>
    screenshotSchema.parse({ mediaType: "image/jpeg", data }),
  );
});

// Catalog selection installs fixed tools; legacy software plans still promise
// command restrictions that a hosted shell cannot enforce.
test("hosted catalog selection preserves rejection of custom execution policies", () => {
  const agent = agentSchema.parse({
    projectId: "test",
    software: { clis: ["gh@2.106.0"] },
  });
  assert.equal(nativePolicyError(agent), undefined);
  for (const extra of [
    { setup: [{ program: "node", args: ["-e", "process.exit(0)"] }] },
    { commands: [{ program: "node", prefix: ["-e"], purpose: "Code" }] },
    { packages: [{ name: "example", version: "1.0.0" }] },
    { credentials: [{ label: "Legacy token", variable: "TOKEN" }] },
  ])
    assert(
      nativePolicyError({
        ...agent,
        software: { ...agent.software!, ...extra },
      }),
    );
  assert(nativePolicyError({ ...agent, strictBrowserScope: true }));
  assert(nativePolicyError({ ...agent, requireCleanup: true }));
});
