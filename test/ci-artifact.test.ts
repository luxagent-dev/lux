// Failures: consumers wait behind completed builds, accept a failed producer,
// confuse a previous attempt's artifact, or wait forever after cancellation.
import test from "node:test";
import assert from "node:assert/strict";
import { artifactState } from "../scripts/ci-artifact.mjs";
test("artifact readiness requires this run's unique output and a healthy producer", () => {
  const expected = { name: "queue-app-" + "a".repeat(40), runId: 42 };
  const producer = { status: "in_progress", conclusion: null };
  const artifact = {
    id: 1,
    name: expected.name,
    expired: false,
    workflow_run: { id: 42 },
  };
  assert.equal(artifactState([], producer, expected), "waiting");
  assert.equal(artifactState([artifact], producer, expected), "available");
  assert.equal(
    artifactState(
      [artifact],
      { status: "completed", conclusion: "success" },
      expected,
    ),
    "available",
  );
  for (const conclusion of ["failure", "cancelled", "timed_out", "skipped"])
    assert.throws(() =>
      artifactState([artifact], { status: "completed", conclusion }, expected),
    );
  assert.throws(() =>
    artifactState([], { status: "completed", conclusion: "success" }, expected),
  );
  assert.throws(() => artifactState([artifact, artifact], producer, expected));
  assert.throws(() =>
    artifactState(
      [{ ...artifact, workflow_run: { id: 43 } }],
      producer,
      expected,
    ),
  );
  assert.equal(
    artifactState([{ ...artifact, expired: true }], producer, expected),
    "waiting",
  );
});
