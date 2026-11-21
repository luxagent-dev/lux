// Failures: a push checks a different checkout, dirty files mask a committed bug,
// new branches omit files, native checks fail open, or deleted files are checked.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "lux-push-hook-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  await mkdir(join(root, "src"));
  await mkdir(join(root, "node_modules/.bin"), { recursive: true });
  await writeFile(join(root, "src/a.ts"), "export const value = 1;\n");
  git("init", "--initial-branch=main");
  git("config", "user.name", "Hook test");
  git("config", "user.email", "hook@local.invalid");
  git("add", "src");
  git("commit", "-m", "base");
  const base = git("rev-parse", "HEAD");
  await writeFile(join(root, "src/a.ts"), "export const value = 2;\n");
  git("commit", "-am", "change");
  const head = git("rev-parse", "HEAD");
  for (const tool of ["oxlint", "bun"]) {
    await writeFile(
      join(root, "node_modules/.bin", tool),
      `#!${process.execPath}\nconst fs=require('node:fs'),path=require('node:path');const tool=path.basename(process.argv[1]);fs.appendFileSync('calls.jsonl',JSON.stringify({tool,args:process.argv.slice(2)})+'\\n');process.exit(process.env.FAIL_TOOL===tool?7:0);\n`,
      { mode: 0o755 },
    );
  }
  const run = (options: { fail?: string; base?: string; head?: string } = {}) =>
    spawnSync(process.execPath, [resolve("scripts/pre-push.mjs")], {
      cwd: root,
      encoding: "utf8",
      input: `refs/heads/main ${options.head || head} refs/heads/main ${options.base || base}\n`,
      env: {
        ...process.env,
        PATH: `${join(root, "node_modules/.bin")}:${process.env.PATH}`,
        FAIL_TOOL: options.fail || "",
      },
    });
  return {
    root,
    git,
    base,
    head,
    run,
    close: () => rm(root, { recursive: true, force: true }),
  };
}

test("the actual pre-push entry checks changed files and writes a receipt", async () => {
  const f = await fixture();
  try {
    const result = f.run();
    assert.equal(result.status, 0, result.stderr);
    const calls = (await readFile(join(f.root, "calls.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((s) => JSON.parse(s));
    assert.deepEqual(
      calls.map((c) => [c.tool, c.args[0]]),
      [
        ["bun", "fmt"],
        ["oxlint", "--deny-warnings"],
        ["bun", "check"],
      ],
    );
    for (const c of calls.filter((c) => c.args[0] !== "check"))
      assert(c.args.includes("src/a.ts"));
    const receipt = JSON.parse(
      await readFile(join(f.root, "test-results/pre-push.json"), "utf8"),
    );
    assert.equal(receipt.passed, true);
    assert.equal(receipt.sourceSha, f.head);
    assert(receipt.elapsedMs < 9000);
  } finally {
    await f.close();
  }
});
test("native failures and a dirty or different checkout reject the push", async () => {
  const f = await fixture();
  try {
    assert.notEqual(f.run({ fail: "oxlint" }).status, 0);
    assert.notEqual(f.run({ head: f.base }).status, 0);
    await writeFile(join(f.root, "src/a.ts"), "export const value = 3;\n");
    assert.notEqual(f.run().status, 0);
  } finally {
    await f.close();
  }
});
test("new branches check the complete tracked tree", async () => {
  const f = await fixture();
  try {
    assert.equal(f.run({ base: "0".repeat(40) }).status, 0);
  } finally {
    await f.close();
  }
});

test("deleting a source still runs the dependent type check", async () => {
  const f = await fixture();
  try {
    f.git("rm", "src/a.ts");
    f.git("commit", "-m", "delete source");
    const result = f.run({ head: f.git("rev-parse", "HEAD"), base: f.head });
    assert.equal(result.status, 0, result.stderr);
    let calls: { tool: string }[] = [];
    try {
      calls = (await readFile(join(f.root, "calls.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    } catch {
      /* No commands is the failure being checked. */
    }
    assert.deepEqual(
      calls.map((call) => call.tool),
      ["bun"],
    );
  } finally {
    await f.close();
  }
});
