import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { copyFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Pool } from "pg";
import { workerCases } from "./ci-partitions.mjs";
import { caseWrappers } from "./test-cases.mjs";

// ci-clean-local.sh derives the same names to remove workers after a forced exit.
export function workerCaseInstance(instance, scenario) {
  assert.match(instance, /^lux-local-[a-f0-9]{16}$/);
  assert(workerCases.includes(scenario), "Unknown worker scenario.");
  return `lux-local-${createHash("sha256").update(`${instance}-${scenario}`).digest("hex").slice(0, 16)}`;
}
// A scenario mostly waits for its own worker. Each one owns its database,
// Podman instance, and outputs, so a sibling cannot see or remove its workers.
async function run(scenario, file) {
  const source = new URL(process.env.LUX_TEST_DATABASE_URL);
  assert.match(source.pathname, /^\/lux_test_[a-z0-9_]+$/);
  const name = `lux_test_worker_${scenario}`;
  const admin = new Pool({ connectionString: source.toString(), max: 1 });
  try {
    await admin.query(`CREATE DATABASE ${name}`);
    source.pathname = `/${name}`;
    const code = await new Promise((done, fail) => {
      const child = spawn(process.execPath, [file], {
        stdio: "inherit",
        env: {
          ...process.env,
          LUX_LOCAL_INSTANCE: workerCaseInstance(
            process.env.LUX_LOCAL_INSTANCE,
            scenario,
          ),
          LUX_TEST_DATABASE_URL: source.toString(),
        },
      });
      child.once("error", fail);
      child.once("exit", (value) => done(value ?? 1));
    });
    assert.equal(code, 0, `The ${scenario} worker scenario failed.`);
    const output = join(file, "../test-results/worker-cases.json");
    const receipt = JSON.parse(await readFile(output, "utf8"));
    assert.equal(receipt.passed, true);
    assert.deepEqual(receipt.cases, [scenario]);
    await copyFile(output, `test-results/worker-cases-${scenario}.json`);
  } finally {
    await admin
      .query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
      .finally(() => admin.end());
  }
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
  // Every scenario settles and cleans up before one failure ends the command.
  const results = await Promise.allSettled(
    workerCases.map((scenario, index) => run(scenario, files[index])),
  );
  for (const result of results)
    if (result.status === "rejected") {
      console.error(result.reason);
      process.exitCode = 1;
    }
}
