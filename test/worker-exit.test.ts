import { test } from "node:test";
import assert from "node:assert/strict";
import { retirementError, workerExitMessage } from "../src/dispatch.ts";

test("worker exits keep the recorded process status", () => {
  assert.match(
    workerExitMessage({
      id: "worker",
      name: "worker",
      state: "stopped",
      config: {},
      events: [
        { type: "exit", request: { exit_event: { exit_code: 1, signal: 9 } } },
      ],
    }),
    /code 1 and signal 9/,
  );
});

test("completed runs retire without a false worker error", () => {
  const machine = {
    id: "worker",
    name: "worker",
    state: "stopped",
    config: {},
    events: [{ type: "exit", request: { exit_event: { exit_code: 0 } } }],
  };
  assert.equal(retirementError("completed", null, machine), null);
  assert.match(retirementError("running", null, machine)!, /before completion/);
});
