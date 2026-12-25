// Failure cases for syncing the Mac mini Git backup with GitHub:
// - a branch pushed only to the Mac mini during an outage is deleted or
//   overwritten by the next sync;
// - a branch that moved on GitHub stays stale on the Mac mini;
// - a branch changed on both sides is force-pushed either way and loses commits;
// - a sync rewinds a GitHub branch the Mac mini is behind on;
// - a branch deleted on GitHub (a merged PR) is pushed back to GitHub forever;
// - an unreachable GitHub makes the sync change or delete anything.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = new URL("../scripts/mini-backup.mjs", import.meta.url).pathname;
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

// Backup checks must execute the same affected feedback command and base as CI.
test("backup CI retains the affected test command from the workflow", async () => {
  const { ciCommands } = await import("../scripts/mini-backup.mjs");
  const workflow =
    'run: bun run --parallel --no-exit-on-error lint check\nrun: node scripts/ci-feedback.mjs --base "$CI_BASE_SHA"\n';
  assert.deepEqual(ciCommands(workflow, "a".repeat(40)), [
    ["bun", ["run", "lint"]],
    ["bun", ["run", "check"]],
    ["node", ["scripts/ci-feedback.mjs", "--base", "a".repeat(40)]],
  ]);
  assert.throws(() => ciCommands(workflow, "not-a-commit"));
});

function setup() {
  const root = mkdtempSync(join(tmpdir(), "lux-mini-backup-"));
  const github = join(root, "github.git");
  const mini = join(root, "mini.git");
  const work = join(root, "work");
  git(root, "init", "-q", "--bare", "-b", "main", github);
  git(root, "init", "-q", "-b", "main", work);
  git(work, "remote", "add", "github", github);
  git(work, "remote", "add", "mini", mini);
  const commit = (message: string) => {
    writeFileSync(join(work, "file"), message);
    git(work, "add", "file");
    git(
      work,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "commit",
      "-q",
      "-m",
      message,
    );
    return git(work, "rev-parse", "HEAD");
  };
  const sync = (remote = github) =>
    JSON.parse(
      execFileSync(
        "node",
        [script, "sync", "--repo", mini, "--github", remote],
        { encoding: "utf8" },
      ),
    );
  const head = (repo: string, branch: string) => {
    try {
      return git(repo, "rev-parse", "--verify", `refs/heads/${branch}`);
    } catch {
      return undefined;
    }
  };
  return { root, github, mini, work, commit, sync, head };
}

test("backup checks stop when the isolated worker is unavailable", (t) => {
  const s = setup();
  t.after(() => rmSync(s.root, { recursive: true, force: true }));
  const bin = join(s.root, "bin");
  mkdirSync(bin);
  for (const directory of ["scripts", "src", ".github/workflows"])
    mkdirSync(join(s.work, directory), { recursive: true });
  copyFileSync(script, join(s.work, "scripts/mini-backup.mjs"));
  copyFileSync(
    new URL("../src/repository.ts", import.meta.url),
    join(s.work, "src/repository.ts"),
  );
  writeFileSync(
    join(s.work, ".github/workflows/check.yml"),
    "run: bun run --parallel lint\n",
  );
  writeFileSync(join(s.work, "package.json"), '{"scripts":{"lint":"exit 0"}}');
  git(s.work, "add", ".");
  s.commit("base");
  git(s.work, "push", "-q", "github", "main");
  git(s.work, "checkout", "-q", "-b", "candidate");
  s.commit("candidate");
  git(s.work, "push", "-q", "github", "candidate");
  writeFileSync(
    join(bin, "podman"),
    "#!/bin/sh\necho worker-unavailable >&2\nexit 125\n",
    { mode: 0o755 },
  );
  const hostBun = join(s.root, "host-bun");
  writeFileSync(join(bin, "bun"), '#!/bin/sh\ntouch "$HOST_BUN"\nexit 1\n', {
    mode: 0o755,
  });

  const result = spawnSync(
    process.execPath,
    [
      join(s.work, "scripts/mini-backup.mjs"),
      "check",
      "--head",
      "candidate",
      "--base",
      "main",
      "--remote",
      "github",
    ],
    {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        HOST_BUN: hostBun,
      },
      encoding: "utf8",
    },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /worker-unavailable/);
  assert.equal(existsSync(hostBun), false);
  assert.equal(existsSync(join(s.work, "test-results/mini-ci")), false);
});

test("sync creates the backup and fast-forwards branches GitHub moved", (t) => {
  const s = setup();
  t.after(() => rmSync(s.root, { recursive: true, force: true }));
  s.commit("one");
  git(s.work, "push", "-q", "github", "main");
  s.sync();
  assert.equal(s.head(s.mini, "main"), s.head(s.github, "main"));
  const two = s.commit("two");
  git(s.work, "push", "-q", "github", "main");
  const result = s.sync();
  assert.deepEqual(result.fastForwarded, ["main"]);
  assert.equal(s.head(s.mini, "main"), two);
});

test("work pushed only to the Mac mini survives and goes to GitHub", (t) => {
  const s = setup();
  t.after(() => rmSync(s.root, { recursive: true, force: true }));
  s.commit("one");
  git(s.work, "push", "-q", "github", "main");
  s.sync();
  // GitHub is down: the agent pushes a new branch and a main commit here.
  git(s.work, "checkout", "-q", "-b", "outage-fix");
  const fix = s.commit("fix");
  git(s.work, "push", "-q", "mini", "outage-fix", "outage-fix:main");
  const down = s.sync(join(s.root, "missing.git"));
  assert.equal(down.unreachable, true);
  assert.equal(s.head(s.mini, "outage-fix"), fix);
  assert.equal(s.head(s.mini, "main"), fix);
  // GitHub is back.
  const result = s.sync();
  assert.deepEqual(result.pushed.sort(), ["main", "outage-fix"]);
  assert.equal(s.head(s.github, "outage-fix"), fix);
  assert.equal(s.head(s.github, "main"), fix);
});

test("a branch changed on both sides is reported and left alone", (t) => {
  const s = setup();
  t.after(() => rmSync(s.root, { recursive: true, force: true }));
  const base = s.commit("one");
  git(s.work, "push", "-q", "github", "main");
  s.sync();
  const github = s.commit("github side");
  git(s.work, "push", "-q", "github", "main");
  git(s.work, "reset", "-q", "--hard", base);
  const mini = s.commit("mini side");
  git(s.work, "push", "-q", "mini", "main");
  const result = s.sync();
  assert.deepEqual(result.diverged, ["main"]);
  assert.equal(s.head(s.github, "main"), github);
  assert.equal(s.head(s.mini, "main"), mini);
});

test("a branch deleted on GitHub is removed, not pushed back", (t) => {
  const s = setup();
  t.after(() => rmSync(s.root, { recursive: true, force: true }));
  s.commit("one");
  git(s.work, "push", "-q", "github", "main", "main:merged-pr");
  s.sync();
  git(s.github, "branch", "-D", "merged-pr");
  const result = s.sync();
  assert.deepEqual(result.deleted, ["merged-pr"]);
  assert.deepEqual(result.pushed, []);
  assert.equal(s.head(s.mini, "merged-pr"), undefined);
  assert.equal(s.head(s.github, "merged-pr"), undefined);
});

// Failure cases for the billing bypass, which merges without GitHub CI:
// - a real test failure is bypassed because another check hit billing;
// - a check that is still running, or a cancelled check, counts as billing;
// - a PR whose GitHub checks all passed is merged through the bypass;
// - the Mac mini's own status counts as a GitHub check.
test("only a billing block allows the CI bypass", async () => {
  const { billingBlock } = await import("../scripts/mini-backup.mjs");
  const billing =
    "The job was not started because recent account payments have failed or your spending limit needs to be increased.";
  const run = (conclusion: string, annotations: string[] = []) => ({
    name: "test",
    status: "COMPLETED",
    conclusion,
    annotations,
  });
  assert.equal(billingBlock([run("FAILURE", [billing])]).allowed, true);
  assert.equal(
    billingBlock([run("FAILURE", [billing]), run("SUCCESS")]).allowed,
    true,
  );
  assert.equal(
    billingBlock([
      run("FAILURE", [billing]),
      run("FAILURE", ["2 tests failed"]),
    ]).allowed,
    false,
  );
  assert.equal(billingBlock([run("CANCELLED")]).allowed, false);
  assert.equal(
    billingBlock([
      run("FAILURE", [billing]),
      { name: "test", status: "IN_PROGRESS", conclusion: "", annotations: [] },
    ]).allowed,
    false,
  );
  assert.equal(billingBlock([run("SUCCESS")]).allowed, false);
  assert.equal(billingBlock([]).allowed, false);
});
