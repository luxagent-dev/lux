// Failures: unrelated or already-closed promotion events enter the serialized
// writer queue; a real integration/deploy completion or retry is dropped.
import test from "node:test";
import assert from "node:assert/strict";
import { controlsQueue } from "../scripts/queue-events.mjs";

test("only events that can advance an active release enter queue control", () => {
  const pull = {
    number: 1,
    state: "open",
    base: { ref: "main" },
    head: { ref: "lux-queue/batch/" + "a".repeat(40) },
  };
  for (const action of ["synchronize", "ready_for_review"])
    assert(
      controlsQueue("pull_request_target", { action, pull_request: pull }),
    );
  for (const name of ["queue:ready", "queue:retry"])
    assert(
      controlsQueue("pull_request_target", {
        action: "labeled",
        label: { name },
        pull_request: pull,
      }),
    );
  assert(
    !controlsQueue("pull_request_target", {
      action: "labeled",
      label: { name: "documentation" },
      pull_request: pull,
    }),
  );
  assert(
    controlsQueue("pull_request_target", {
      action: "closed",
      pull_request: { ...pull, state: "closed" },
    }),
  );
  assert(
    !controlsQueue("pull_request_target", {
      action: "synchronize",
      pull_request: { ...pull, base: { ref: "dev" } },
    }),
  );
  assert(
    !controlsQueue("workflow_run", {
      workflow_run: { name: "Check", pull_requests: [] },
    }),
  );
  for (const name of ["Queue integration", "Queued production release"])
    assert(controlsQueue("workflow_run", { workflow_run: { name } }));
  assert(
    !controlsQueue("pull_request_target", {
      action: "closed",
      pull_request: { ...pull, state: "closed", merged: true },
    }),
  );
  assert(
    controlsQueue("workflow_run", {
      workflow_run: {
        name: "Check",
        event: "push",
        head_branch: "main",
        pull_requests: [],
      },
    }),
  );
  assert(controlsQueue("workflow_dispatch", {}));
});
