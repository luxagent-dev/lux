// Failure: the database blocks evidence startup, or its failure returns control
// to cleanup while the evidence container can still be created afterward.
import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { serviceReadiness } from "../scripts/local.ts";

function pending() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

test("independent services start together and both settle before cleanup can run", async () => {
  const database = pending();
  const evidence = pending();
  const started: string[] = [];
  let finished = false;
  const result = serviceReadiness(
    async () => {
      started.push("database");
      await database.promise;
    },
    async () => {
      started.push("evidence");
      await evidence.promise;
    },
  );
  const observed = result.then(
    () => {
      finished = true;
    },
    (error) => {
      finished = true;
      throw error;
    },
  );
  const rejected = assert.rejects(observed, /database unavailable/);
  await setImmediate();
  assert.deepEqual(started, ["database", "evidence"]);
  database.reject(new Error("database unavailable"));
  await setImmediate();
  assert.equal(finished, false);
  evidence.resolve();
  await rejected;
  assert.equal(finished, true);
});

test("a synchronous service failure still waits for the other startup branch", async () => {
  let evidenceReady = false;
  await assert.rejects(
    serviceReadiness(
      () => {
        throw Error("cannot start");
      },
      async () => {
        await setImmediate();
        evidenceReady = true;
      },
    ),
    /cannot start/,
  );
  assert(evidenceReady);
  await serviceReadiness(
    async () => {},
    async () => {},
  );
});
