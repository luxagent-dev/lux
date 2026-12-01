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
      workflow_run: {
        name: "Check",
        path: ".github/workflows/check.yml",
        pull_requests: [],
      },
    }),
  );
  for (const name of ["Queue integration", "Queued production release"])
    assert(
      controlsQueue("workflow_run", {
        workflow_run: {
          name,
          path:
            name === "Queue integration"
              ? ".github/workflows/queue-integration.yml"
              : ".github/workflows/queue-release.yml",
          head_branch: "main",
        },
      }),
    );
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
        path: ".github/workflows/check.yml",
        event: "push",
        head_branch: "main",
        pull_requests: [],
      },
    }),
  );
  assert(controlsQueue("workflow_dispatch", {}));
});

test("custom run titles use stable workflow paths and unrelated names cannot spoof them", () => {
  const candidate = "a".repeat(40);
  assert(
    controlsQueue("workflow_run", {
      workflow_run: {
        name: `Integrate ${candidate} attempt 1`,
        path: ".github/workflows/queue-integration.yml",
        head_branch: "main",
      },
    }),
  );
  assert(
    controlsQueue("workflow_run", {
      workflow_run: {
        name: "A human pull request title",
        path: ".github/workflows/check.yml",
        pull_requests: [{ base: { ref: "main" }, head: { ref: "feature" } }],
      },
    }),
  );
  assert(
    !controlsQueue("workflow_run", {
      workflow_run: {
        name: "Queue integration",
        path: ".github/workflows/unrelated.yml",
        head_branch: "main",
      },
    }),
  );
});
