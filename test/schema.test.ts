import { test } from "node:test";
import assert from "node:assert/strict";
import { deploymentCommands } from "../scripts/vercel-build.ts";
import {
  DatabaseMigrationError,
  requireCurrentSchema,
  SCHEMA_VERSION,
} from "../src/schema.ts";
import { failure } from "../src/hosted-api.ts";

test("production builds compile and migrate before release", () => {
  assert.deepEqual(deploymentCommands("production"), [
    ["bun", ["run", "build"]],
    ["bun", ["run", "migrate"]],
  ]);
  assert.deepEqual(deploymentCommands("preview"), [["bun", ["run", "build"]]]);
  assert.deepEqual(deploymentCommands("production", true), [
    ["bun", ["run", "build"]],
  ]);
});

test("the runtime rejects and rechecks an old database schema", async () => {
  let version = SCHEMA_VERSION - 1,
    calls = 0;
  const store = {
    pool: {},
    query: async () => {
      calls++;
      return { rows: [{ version }] };
    },
  };
  await assert.rejects(
    requireCurrentSchema(store),
    (error: DatabaseMigrationError) =>
      error.code === "database_migration_required" && error.status === 503,
  );
  version = SCHEMA_VERSION;
  await requireCurrentSchema(store);
  await requireCurrentSchema(store);
  assert.equal(calls, 2);
});

test("a missing database table returns a safe service error", async () => {
  const response = failure({ code: "42P01" });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    code: "database_migration_required",
    error: "Lux is temporarily unavailable. Please try again later.",
  });
});
