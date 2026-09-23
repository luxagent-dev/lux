import { test } from "node:test";
import assert from "node:assert/strict";
import { Fly, type FlyMachine } from "../src/fly.ts";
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

test("Fly deletion accepts absence or an owned destroyed record, but not live compute", async () => {
  const machine: FlyMachine = {
    id: "machine",
    name: "lux-run",
    state: "stopped",
    config: { metadata: { lux_run: "run", lux_attempt: "attempt" } },
  };
  class FakeFly extends Fly {
    remaining: FlyMachine | null = null;
    deletes = 0;
    override async request<T>(_path: string, method = "GET"): Promise<T> {
      if (method === "DELETE") {
        this.deletes++;
        return null as T;
      }
      return this.remaining as T;
    }
  }
  const fly = new FakeFly();
  await fly.destroy(machine, "run", "attempt");
  fly.remaining = { ...machine, state: "destroyed" };
  await fly.destroy(machine, "run", "attempt");
  const deletes = fly.deletes;
  await fly.destroy(fly.remaining, "run", "attempt");
  assert.equal(fly.deletes, deletes);
  await assert.rejects(
    fly.destroy(fly.remaining, "other", "attempt"),
    /ownership/,
  );
  assert.equal(fly.deletes, deletes);
  fly.remaining = machine;
  await assert.rejects(
    fly.destroy(machine, "run", "attempt"),
    /not yet confirmed/,
  );
  fly.remaining = {
    ...machine,
    state: "destroyed",
    config: { metadata: { lux_run: "other", lux_attempt: "attempt" } },
  };
  await assert.rejects(
    fly.destroy(machine, "run", "attempt"),
    /not yet confirmed/,
  );
});
