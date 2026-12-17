import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { copyFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Pool } from "pg";
import { workerCases } from "./ci-partitions.mjs";
import { migrate } from "./migrate.ts";
import { takeSlot } from "./ci-slot.mjs";
import { caseWrappers } from "./test-cases.mjs";
import { withDatabaseClient } from "../src/database-client.ts";
import { provisionRuntimeRole } from "../src/database-permissions.ts";

// ci-clean-local.sh derives the same names to remove workers after a forced exit.
export function workerCaseInstance(instance, scenario) {
  assert.match(instance, /^lux-local-[a-f0-9]{16}$/);
  assert(workerCases.includes(scenario), "Unknown worker scenario.");
  return `lux-local-${createHash("sha256").update(`${instance}-${scenario}`).digest("hex").slice(0, 16)}`;
}
const database = (url, name) => {
  const value = new URL(url);
  value.pathname = `/${name}`;
  return value.toString();
};
const withPool = async (connectionString, work) => {
  const pool = new Pool({ connectionString, max: 1 });
  try {
    return await work(pool);
  } finally {
    await pool.end();
  }
};
// A scenario mostly waits for its own worker. Each one owns its database,
// Podman instance, and outputs, so a sibling cannot see or stop its runs. The
// database is prepared like the local one, with the restricted runtime role.
async function prepare(scenario) {
  const { LUX_MIGRATION_DATABASE_URL: owner, LUX_RUNTIME_DATABASE_URL } =
    process.env;
  const name = `lux_test_worker_${scenario}`;
  const runtime = new URL(LUX_RUNTIME_DATABASE_URL);
  await withPool(owner, async (admin) => {
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${name}`);
  });
  await withPool(database(owner, name), async (pool) => {
    await migrate(pool);
    await withDatabaseClient(pool, (client) =>
      provisionRuntimeRole(client, {
        name: runtime.username,
        password: runtime.password,
      }),
    );
  });
  return {
    LUX_LOCAL_INSTANCE: workerCaseInstance(
      process.env.LUX_LOCAL_INSTANCE,
      scenario,
    ),
    LUX_TEST_DATABASE_URL: database(owner, name),
    LUX_MIGRATION_DATABASE_URL: database(owner, name),
    LUX_RUNTIME_DATABASE_URL: database(LUX_RUNTIME_DATABASE_URL, name),
    DATABASE_URL: database(LUX_RUNTIME_DATABASE_URL, name),
  };
}
async function run(scenario, file, environment) {
  const slot = await takeSlot();
  const code = await new Promise((done, fail) => {
    const child = spawn(process.execPath, [file], {
      stdio: "inherit",
      env: { ...process.env, ...environment, LUX_CI_SLOTS: "" },
    });
    child.once("error", fail);
    child.once("exit", (value) => done(value ?? 1));
  }).finally(() => slot?.close());
  assert.equal(code, 0, `The ${scenario} worker scenario failed.`);
  const output = join(file, "../test-results/worker-cases.json");
  const receipt = JSON.parse(await readFile(output, "utf8"));
  assert.equal(receipt.passed, true);
  assert.deepEqual(receipt.cases, [scenario]);
  await copyFile(output, `test-results/worker-cases-${scenario}.json`);
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const files = await caseWrappers(
    workerCases.map((scenario) => ({
      id: `test/local-infrastructure.ts#scenario=${scenario}`,
      file: "test/local-infrastructure.ts",
      values: { scenario },
    })),
  );
  // The runtime role is shared, so its grants are applied one database at a time.
  const environments = [];
  for (const scenario of workerCases)
    environments.push(await prepare(scenario));
  // Every scenario settles and cleans up before one failure ends the command.
  // The caller then removes the disposable database container and its volume.
  const results = await Promise.allSettled(
    workerCases.map((scenario, index) =>
      run(scenario, files[index], environments[index]),
    ),
  );
  for (const result of results)
    if (result.status === "rejected") {
      console.error(result.reason);
      process.exitCode = 1;
    }
}
