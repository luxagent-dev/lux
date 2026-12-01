// Failures: delegation drops or duplicates files, local checks lose coverage,
// an owned file fails without failing its lane, or CI oversubscribes browsers.
import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  symlink,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import {
  unitBrowserFiles,
  runtimeBrowserFiles,
} from "../scripts/ci-browser-lanes.mjs";

test("the real browser runners retain the full inventory across all three CI lanes", async () => {
  const root = await mkdtemp(join(tmpdir(), "lux-browser-lanes-"));
  const files = [
    ...unitBrowserFiles,
    ...runtimeBrowserFiles,
    "test/unrelated-browser.ts",
  ];
  try {
    await mkdir(join(root, "test"));
    await symlink(resolve("node_modules"), join(root, "node_modules"));
    for (const file of files)
      await writeFile(
        join(root, file),
        `import{appendFileSync}from'node:fs';appendFileSync('executed',${JSON.stringify(file + "\n")});if(process.env.LANE_FAILURE===${JSON.stringify(file)})process.exit(7);`,
      );
    const run = (
      kind: string,
      inventory: string[],
      extra: Record<string, string> = {},
    ) => {
      const environment: NodeJS.ProcessEnv = {
        ...process.env,
        GITHUB_SHA: "",
        LUX_TEST_DATABASE_URL: "",
        LUX_BROWSER_SHARD: "",
        LUX_CI_REVIEW_CLI_LANE: "unit",
        ...extra,
      };
      delete environment.NODE_TEST_CONTEXT;
      return spawnSync(
        process.execPath,
        [
          resolve("scripts/test-suite.mjs"),
          kind,
          "--concurrency=4",
          ...(kind === "browser" ? ["--split-lanes"] : []),
          ...inventory,
        ],
        { cwd: root, env: environment, encoding: "utf8", timeout: 15000 },
      );
    };
    const browser = run("browser", files);
    assert.equal(browser.status, 0, browser.stdout + browser.stderr);
    const owned = run("browser-unit", unitBrowserFiles);
    assert.equal(owned.status, 0, owned.stdout + owned.stderr);
    const runtime = run("browser-unit", runtimeBrowserFiles);
    assert.equal(runtime.status, 0, runtime.stdout + runtime.stderr);
    assert.deepEqual(
      (await readFile(join(root, "executed"), "utf8"))
        .trim()
        .split("\n")
        .sort(),
      [...files].sort(),
    );
    const receipt = JSON.parse(
      await readFile(join(root, "test-results/suite-browser.json"), "utf8"),
    );
    assert.deepEqual(receipt.delegated, [
      ...unitBrowserFiles,
      ...runtimeBrowserFiles,
    ]);
    assert.equal(receipt.concurrency, 2);
    const failed = run("browser-unit", unitBrowserFiles, {
      LANE_FAILURE: unitBrowserFiles[0]!,
    });
    assert.equal(failed.status, 1, failed.stdout + failed.stderr);
    await rm(join(root, "executed"));
    const local = run("browser", files, { LUX_CI_REVIEW_CLI_LANE: "" });
    assert.equal(local.status, 0, local.stdout + local.stderr);
    assert.deepEqual(
      (await readFile(join(root, "executed"), "utf8"))
        .trim()
        .split("\n")
        .sort(),
      [...files].sort(),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
