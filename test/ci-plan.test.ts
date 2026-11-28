// Failures: transitive consumers are missed, configuration/deletions narrow the
// suite, web runtime imports evade the graph, or the queue trusts a PR selection.
import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  rm,
  rename,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "lux-ci-plan-"));
  for (const dir of ["src", "web", "test"]) await mkdir(join(root, dir));
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({
      type: "module",
      scripts: {
        test: "node --test test/*.test.ts",
        "test:browser": "node --test test/app-browser.ts",
      },
    }),
  );
  await writeFile(join(root, "src/value.ts"), "export const value = 1;\n");
  await writeFile(
    join(root, "src/consumer.ts"),
    'export { value } from "./value.ts";\n',
  );
  await writeFile(join(root, "web/app.tsx"), "export const html = 1;\n");
  await writeFile(
    join(root, "test/value.test.ts"),
    'import test from "node:test"; import assert from "node:assert/strict"; import {value} from "../src/consumer.ts"; test("value",()=>assert.equal(value,1));\n',
  );
  await writeFile(
    join(root, "test/unrelated.test.ts"),
    'import test from "node:test";test("other",()=>{});\n',
  );
  await writeFile(join(root, "test/app-browser.ts"), "export {};\n");
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  execFileSync("git", ["add", "."], { cwd: root });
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
      "-m",
      "Fixture",
    ],
    { cwd: root },
  );
  const plan = (...changed: string[]) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [
          resolve("scripts/ci-plan.mjs"),
          "--root",
          root,
          "--changed",
          ...changed,
        ],
        { encoding: "utf8" },
      ),
    );
  return {
    root,
    plan,
    close: () => rm(root, { recursive: true, force: true }),
  };
}
test("PR selection follows transitive imports and includes browser runtime consumers", async () => {
  const f = await fixture();
  try {
    assert.deepEqual(f.plan("src/value.ts").unit, ["test/value.test.ts"]);
    assert.deepEqual(f.plan("web/app.tsx").browser, ["test/app-browser.ts"]);
    assert.deepEqual(f.plan("test/unrelated.test.ts").unit, [
      "test/unrelated.test.ts",
    ]);
  } finally {
    await f.close();
  }
});
test("configuration, deleted sources, and unknown inputs select the full feedback suite", async () => {
  const f = await fixture();
  try {
    for (const name of [
      "package.json",
      "src/deleted.ts",
      "migrations/001.sql",
    ]) {
      const plan = f.plan(name);
      assert.equal(plan.full, true);
      assert.equal(plan.unit.length, 2);
      assert.equal(plan.browser.length, 1);
    }
  } finally {
    await f.close();
  }
});
test("a real error hidden from PR selection still fails the full queue command", async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.root, "src/value.ts"), "export const value = 2;\n");
    const deliberatelyWrongPlan = f.plan("test/unrelated.test.ts");
    const childEnv = { ...process.env };
    delete childEnv.NODE_TEST_CONTEXT;
    // This synthetic workspace has no committed candidate identity.
    delete childEnv.GITHUB_SHA;
    const feedback = spawnSync(
      process.execPath,
      ["--test", ...deliberatelyWrongPlan.unit],
      { cwd: f.root, encoding: "utf8", env: childEnv },
    );
    assert.equal(feedback.status, 0);
    const full = spawnSync(
      process.execPath,
      [
        resolve("scripts/test-suite.mjs"),
        "unit",
        "test/value.test.ts",
        "test/unrelated.test.ts",
      ],
      { cwd: f.root, encoding: "utf8", env: childEnv },
    );
    assert.notEqual(full.status, 0);
    assert.match(full.stdout, /value/);
    const receipt = JSON.parse(
      await readFile(join(f.root, "test-results/suite-unit.json"), "utf8"),
    );
    assert.equal(receipt.passed, false);
    assert.equal(receipt.sourceSha, null);
    const timings = JSON.parse(
      await readFile(join(f.root, "test-results/durations-unit.json"), "utf8"),
    );
    assert.equal(timings.files.length, 2);
    assert(
      timings.files.every((file: { elapsedMs: number }) => file.elapsedMs > 0),
    );
    assert.deepEqual(receipt.files, [
      "test/value.test.ts",
      "test/unrelated.test.ts",
    ]);
  } finally {
    await f.close();
  }
});

test("blobless checkout selection needs no old blobs or saved credentials", async () => {
  const f = await fixture();
  const clone = await mkdtemp(join(tmpdir(), "lux-ci-partial-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: f.root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  try {
    git("config", "user.name", "Partial clone check");
    git("config", "user.email", "check@local.invalid");
    git("config", "uploadpack.allowFilter", "true");
    await writeFile(
      join(f.root, "src/old.ts"),
      Array.from(
        { length: 100 },
        (_, i) => `export const value${i} = ${i};`,
      ).join("\n"),
    );
    git("add", ".");
    git("commit", "-m", "base");
    const base = git("rev-parse", "HEAD");
    await rename(join(f.root, "src/old.ts"), join(f.root, "src/new.ts"));
    await writeFile(
      join(f.root, "src/new.ts"),
      Array.from(
        { length: 100 },
        (_, i) => `export const value${i} = ${i + 1};`,
      ).join("\n"),
    );
    git("add", ".");
    git("commit", "-m", "rename");
    execFileSync(
      "git",
      [
        "clone",
        "--filter=blob:none",
        "--no-checkout",
        "--no-local",
        pathToFileURL(f.root).href,
        clone,
      ],
      { stdio: "pipe" },
    );
    execFileSync("git", ["checkout", "--detach", "HEAD"], {
      cwd: clone,
      stdio: "pipe",
    });
    execFileSync(
      "git",
      [
        "remote",
        "set-url",
        "origin",
        pathToFileURL(join(clone, "offline")).href,
      ],
      { cwd: clone },
    );
    const plan = JSON.parse(
      execFileSync(
        process.execPath,
        [resolve("scripts/ci-plan.mjs"), "--root", clone, "--base", base],
        { encoding: "utf8" },
      ),
    );
    assert.equal(plan.full, true);
    assert.equal(plan.unit.length, 2);
  } finally {
    await f.close();
    await rm(clone, { recursive: true, force: true });
  }
});
