// Failures: seeded ordering leaves the longest file last, reordering drops a
// file, or the recorded order disagrees with the real child execution.
import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  rm,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";

test("browser scheduling starts the measured longest file first", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-test-order-"));
  try {
    execFileSync("git", ["init", "--quiet"], { cwd: directory });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=CI",
        "-c",
        "user.email=ci@example.test",
        "-c",
        "core.hooksPath=/dev/null",
        "commit",
        "--quiet",
        "--allow-empty",
        "-m",
        "Fixture",
      ],
      { cwd: directory },
    );
    await mkdir(join(directory, "test"));
    await symlink(resolve("node_modules"), join(directory, "node_modules"));
    await writeFile(join(directory, "package.json"), '{"type":"module"}');
    const files = [
      "test/browser-check.ts",
      "test/token-dialog-browser.ts",
      "test/run-review-browser.ts",
    ];
    for (const file of files)
      await writeFile(
        join(directory, file),
        `import {appendFile} from 'node:fs/promises';await appendFile('executed.jsonl',JSON.stringify('${file}')+String.fromCharCode(10));`,
      );
    const env: NodeJS.ProcessEnv = { ...process.env, LUX_TEST_SEED: "2" };
    delete env.NODE_TEST_CONTEXT;
    delete env.GITHUB_SHA;
    delete env.LUX_BROWSER_SHARD;
    execFileSync(
      process.execPath,
      [
        resolve("scripts/test-suite.mjs"),
        "browser",
        "--concurrency=1",
        ...files,
      ],
      { cwd: directory, env, stdio: "pipe" },
    );
    const result = JSON.parse(
      await readFile(
        join(directory, "test-results/suite-browser.json"),
        "utf8",
      ),
    );
    const actual = (await readFile(join(directory, "executed.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(actual[0], "test/run-review-browser.ts");
    assert.deepEqual(actual, result.executionOrder);
    assert.deepEqual([...actual].sort(), [...files].sort());
    assert(result.passed);
    // A package command and the release inventory may list equal-cost files
    // differently. They must still assign each file to the same shard.
    const tied = ["test/z-order-browser.ts", "test/a-order-browser.ts"];
    for (const file of tied)
      await writeFile(join(directory, file), "export {};\n");
    for (const order of [tied, [...tied].reverse()]) {
      execFileSync(
        process.execPath,
        [resolve("scripts/test-suite.mjs"), "browser", ...order],
        {
          cwd: directory,
          env: {
            ...env,
            LUX_CI_CASES: "true",
            LUX_TEST_SHARD: "1",
            LUX_TEST_SHARDS: "2",
          },
          stdio: "pipe",
        },
      );
      const receipt = JSON.parse(
        await readFile(
          join(directory, "test-results/suite-browser.json"),
          "utf8",
        ),
      );
      assert.deepEqual(receipt.tasks, ["test/a-order-browser.ts"]);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
