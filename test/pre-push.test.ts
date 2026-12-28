// Failures: a push checks a different checkout, dirty files mask a committed bug,
// native checks fail open, or deleted files are checked.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

async function fixture(withDocs = false) {
  const root = await mkdtemp(join(tmpdir(), "lux-push-hook-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  await mkdir(join(root, "src"));
  await mkdir(join(root, "node_modules/.bin"), { recursive: true });
  await writeFile(join(root, "src/a.ts"), "export const value = 1;\n");
  if (withDocs) await mkdir(join(root, "docs"));
  git("init", "--initial-branch=main");
  git("config", "user.name", "Hook test");
  git("config", "user.email", "hook@local.invalid");
  git("add", "src");
  git("commit", "-m", "base");
  const base = git("rev-parse", "HEAD");
  await writeFile(join(root, "src/a.ts"), "export const value = 2;\n");
  if (withDocs) {
    await writeFile(join(root, "docs/page.ts"), "export const page = 1;\n");
    git("add", "docs/page.ts");
  }
  git("commit", "-am", "change");
  const head = git("rev-parse", "HEAD");
  await writeFile(
    join(root, "node_modules/.bin/bun"),
    `#!${process.execPath}\nconst fs=require('node:fs'),path=require('node:path');const tool=path.basename(process.argv[1]);const args=process.argv.slice(2);fs.appendFileSync('calls.jsonl',JSON.stringify({tool,args})+'\\n');process.exit(process.env.FAIL_TOOL===args[0]&&(!process.env.FAIL_PATH||args.includes(process.env.FAIL_PATH))?7:0);\n`,
    { mode: 0o755 },
  );
  const run = (
    options: {
      fail?: string;
      failPath?: string;
      base?: string;
      head?: string;
    } = {},
  ) =>
    spawnSync(process.execPath, [resolve("scripts/pre-push.mjs")], {
      cwd: root,
      encoding: "utf8",
      input: `refs/heads/main ${options.head || head} refs/heads/main ${options.base || base}\n`,
      env: {
        ...process.env,
        PATH: `${join(root, "node_modules/.bin")}:${process.env.PATH}`,
        FAIL_TOOL: options.fail || "",
        FAIL_PATH: options.failPath || "",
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

for (const installed of [false, true]) {
  test(`pre-push lint with docs dependencies ${installed ? "installed" : "missing"}`, async () => {
    const f = await fixture(true);
    try {
      // An existing but incomplete node_modules directory is not an install.
      for (const name of installed
        ? ["fumadocs-core", "fumadocs-mdx"]
        : ["fumadocs-core"]) {
        const dir = join(f.root, "docs/node_modules", name);
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, "package.json"), "{}");
      }
      const result = f.run();
      assert.equal(result.status, 0, result.stderr);
      if (installed) assert.doesNotMatch(result.stderr, /Deferring docs/);
      else
        assert.match(result.stderr, /bun install --cwd docs --frozen-lockfile/);
      const calls = (await readFile(join(f.root, "calls.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line).args);
      assert.deepEqual(calls, [
        ["fmt", "--no-script", "--check", "docs/page.ts", "src/a.ts"],
        [
          "lint",
          "--no-script",
          "--type-aware",
          "--deny-warnings",
          ...(installed ? ["docs/page.ts"] : []),
          "src/a.ts",
        ],
        ...(installed
          ? []
          : [["lint", "--no-script", "--deny-warnings", "docs/page.ts"]]),
        ["check", "--no-script"],
      ]);
      assert.equal(f.run({ fail: "lint", failPath: "src/a.ts" }).status, 1);
      assert.equal(f.run({ fail: "lint", failPath: "docs/page.ts" }).status, 1);
    } finally {
      await f.close();
    }
  });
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
        ["bun", "lint"],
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
    assert.notEqual(f.run({ fail: "lint" }).status, 0);
    assert.notEqual(f.run({ head: f.base }).status, 0);
    await writeFile(join(f.root, "src/a.ts"), "export const value = 3;\n");
    assert.notEqual(f.run().status, 0);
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
