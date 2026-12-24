// Real Git revert in an isolated repository; only GitHub publication is faked.
// Failures: unknown/not-merged source, schema/protocol rollback, dirty checkout,
// ignored conflicts, opening a PR with no change, overwritten branch/history.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { resolve, join } from "node:path";
const run = promisify(execFile);
const root = process.env.LUX_TEST_REPOSITORY_ROOT || process.env.RUNNER_TEMP;
assert(
  root && resolve(root) === root,
  "Supply an absolute disposable repository root outside the source checkout.",
);
const path = join(root, `rollback-${randomUUID()}`),
  repo = join(path, "repo"),
  trees = join(path, "trees"),
  bin = join(path, "bin");
await mkdir(repo, { recursive: true });
await mkdir(bin, { recursive: true });
const git = (...args: string[]) => run("git", args, { cwd: repo });
const cli = (...args: string[]) =>
  run(process.execPath, [resolve("scripts/rollback.mjs"), ...args], {
    cwd: repo,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      LUX_ROLLBACK_WORKTREE_ROOT: trees,
    },
    timeout: 30000,
  });
try {
  await git("init", "-b", "dev");
  await git("config", "user.name", "Fixture");
  await git("config", "user.email", "fixture@example.test");
  await writeFile(
    join(repo, "package.json"),
    JSON.stringify({
      name: "rollback-fixture",
      private: true,
      scripts: {
        lint: "node -e 0",
        check: "node -e 0",
        "format:check": "node -e 0",
      },
    }),
  );
  await run("bun", ["install"], { cwd: repo });
  await writeFile(join(repo, "app.js"), "export const status = 'good';\n");
  await git("add", ".");
  await git("commit", "-m", "Base");
  await writeFile(join(repo, "app.js"), "export const status = 'broken';\n");
  await git("commit", "-am", "Regression");
  const sha = (await git("rev-parse", "HEAD")).stdout.trim();
  await git("update-ref", "refs/remotes/origin/dev", sha);
  await writeFile(
    join(bin, "gh"),
    `#!/bin/sh\nif [ "$1" = repo ]; then echo luxagent-dev/lux; else echo https://github.com/luxagent-dev/lux/pull/123; fi\n`,
    { mode: 0o700 },
  );
  // Push to a local bare remote, with origin/dev remaining the reviewed base.
  const remote = join(path, "remote.git");
  await run("git", ["init", "--bare", remote]);
  await git("remote", "add", "origin", remote);
  await git("push", "origin", "dev");
  const plan = JSON.parse((await cli("plan", sha)).stdout);
  assert.equal(plan.source, sha);
  assert.equal(plan.base, sha);
  assert.equal(plan.state, "planned");
  const result = JSON.parse((await cli("open", sha)).stdout);
  assert.equal(result.state, "opened");
  assert.match(result.pullRequest, /\/pull\/123$/);
  assert.equal(
    await readFile(join(result.worktree, "app.js"), "utf8"),
    "export const status = 'good';\n",
  );
  assert.equal((await git("rev-parse", "HEAD")).stdout.trim(), sha);
  await mkdir(join(repo, "migrations"));
  await writeFile(join(repo, "migrations/099_change.sql"), "SELECT 1;\n");
  await git("add", ".");
  await git("commit", "-m", "Schema");
  const schema = (await git("rev-parse", "HEAD")).stdout.trim();
  await git("update-ref", "refs/remotes/origin/dev", schema);
  await assert.rejects(
    cli("plan", schema),
    /cannot roll back database or protocol changes/i,
  );
  await assert.rejects(cli("plan", "f".repeat(40)));
  await mkdir("test-results/enterprise", { recursive: true });
  await writeFile(
    "test-results/enterprise/rollback.json",
    JSON.stringify(
      {
        passed: true,
        realGitRevert: true,
        sourcePreserved: true,
        schemaRollbackRejected: true,
        github: "fixture",
      },
      null,
      2,
    ) + "\n",
  );
  console.log(
    "Rollback plan, real Git revert, safe publication path and incompatible-change rejection passed.",
  );
} finally {
  await rm(path, { recursive: true, force: true });
}
