import assert from "node:assert/strict";
import { test } from "node:test";
import type { Evidence } from "../src/domain.ts";
import { describeTrace } from "../web/trace-model.ts";

test("HTTP trace rows describe the linked saved evidence", () => {
  const evidence: Evidence = {
    id: "evidence",
    createdAt: "2026-01-01T00:00:00.000Z",
    runId: "run",
    phase: "explore",
    kind: "network",
    action: { method: "GET", url: "https://example.test/report" },
    observation: { status: 404 },
    contextId: "context",
  };
  const row: Evidence = {
    ...evidence,
    id: "trace",
    kind: "trace",
    action: {},
    observation: {},
    trace: {
      source: "test",
      traceId: "1".repeat(32),
      spanId: "2".repeat(16),
      type: "tool",
      name: "http",
      status: "completed",
      timing: "observed",
    },
  };

  const { action, target, result, failed } = describeTrace(row, [evidence]);
  assert.deepEqual(
    { action, target, result, failed },
    {
      action: "GET",
      target: "https://example.test/report",
      result: "HTTP 404 · Not found",
      failed: true,
    },
  );
});
