// Failure cases for syncing the Mac mini Git backup with GitHub:
// - a branch pushed only to the Mac mini during an outage is deleted or
//   overwritten by the next sync;
// - a branch that moved on GitHub stays stale on the Mac mini;
// - a branch changed on both sides is force-pushed either way and loses commits;
// - a sync rewinds a GitHub branch the Mac mini is behind on;
// - a branch deleted on GitHub (a merged PR) is pushed back to GitHub forever;
// - an unreachable GitHub makes the sync change or delete anything;
// - a check gives candidate code the controller environment or filesystem;
// - a passing check crashes before it reports, so nothing can be merged on it.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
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
  const workflow = (tests: string) =>
    `run: bun run --parallel --no-exit-on-error lint check\n${tests}\n`;
  for (const runtime of ["node", "bun"]) {
    const source = workflow(
      `run: ${runtime} scripts/ci-feedback.mjs --base "$CI_BASE_SHA"`,
    );
    assert.deepEqual(ciCommands(source, "a".repeat(40)), [
      ["bun", ["run", "lint"]],
      ["bun", ["run", "check"]],
      [runtime, ["scripts/ci-feedback.mjs", "--base", "a".repeat(40)]],
    ]);
    assert.throws(() => ciCommands(source, "not-a-commit"));
  }
  assert.throws(
    () =>
      ciCommands(workflow("run: bunx scripts/ci-feedback.mjs"), "a".repeat(40)),
    /unknown way/,
  );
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
    job: { runner_id: 0, steps: [] },
    status: "COMPLETED",
    conclusion,
    annotations,
  });
  const blocked = run("FAILURE", [billing]);
  assert.equal(billingBlock([blocked]).allowed, true);
  for (const job of [
    undefined,
    { runner_id: 8, steps: [] },
    { runner_id: 0, steps: [{ name: "Require all applicable checks" }] },
  ])
    assert.equal(
      billingBlock([
        { ...blocked, name: "pages" },
        { ...blocked, job },
      ]).allowed,
      false,
    );
  assert.equal(
    billingBlock([run("FAILURE", ["billing test failed"])]).allowed,
    false,
  );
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

test("a backup check reports whether it passed and what it ran", async () => {
  const { statusDescription } = await import("../scripts/mini-backup.mjs");
  const step = (command: string, exitCode: number) => ({ command, exitCode });
  assert.equal(
    statusDescription({
      host: "mini",
      passed: true,
      steps: [step("git merge", 0), step("bun run lint", 0)],
    }),
    "Passed on mini: bun run lint",
  );
  assert.equal(
    statusDescription({
      host: "mini",
      passed: false,
      steps: [step("git merge", 0), step("bun run lint", 1)],
    }),
    "Failed on mini: bun run lint",
  );
  assert.equal(
    statusDescription({
      host: "mini",
      passed: true,
      steps: [step("x".repeat(200), 0)],
    }).length,
    140,
  );
});

function checkFixture(t: { after: (fn: () => void) => void }) {
  const s = setup();
  t.after(() => rmSync(s.root, { recursive: true, force: true }));
  const bin = join(s.root, "bin");
  mkdirSync(bin);
  const write = (path: string, contents: string) => {
    writeFileSync(join(s.work, path), contents);
    git(s.work, "add", "--", path);
  };
  mkdirSync(join(s.work, ".github/workflows"), { recursive: true });
  const plan = ".github/workflows/check.yml";
  write(plan, "run: bun run --parallel --no-exit-on-error lint check\n");
  write(
    "package.json",
    JSON.stringify({
      name: "mini-fixture",
      type: "module",
      packageManager: "bun@1.5.0",
      scripts: {
        postinstall: "node probe.cjs install",
        lint: "node probe.cjs lint",
        check: "node probe.cjs check",
      },
    }),
  );
  const base = s.commit("base");
  git(s.work, "push", "-q", "github", "main");
  git(s.work, "remote", "add", "origin", s.github);
  git(s.work, "checkout", "-q", "-b", "candidate");
  // A proposed workflow change can't remove commands from the controller's plan.
  write(plan, "run: bun run --parallel lint\n");
  const hostFile = join(s.root, "operator-file");
  writeFileSync(hostFile, "fake operator data");
  write(
    "probe.cjs",
    `
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const phase = process.argv[2];
assert.equal(process.getuid(), 10001);
assert.equal(process.getgid(), 10001);
assert.equal(process.env.HOME, "/worker/home");
for (const key of ["GH_TOKEN", "OPERATOR_SENTINEL", "SSH_AUTH_SOCK", "DOCKER_HOST", "HTTP_PROXY"]) {
  assert.equal(process.env[key], undefined, key);
}
for (const path of [${JSON.stringify(hostFile)}, "/worker/home/.git-credentials", "/var/run/docker.sock"]) {
  assert.equal(fs.existsSync(path), false, path);
}
assert.deepEqual(fs.readdirSync("/sys/class/net"), ["lo"]);
assert.match(fs.readFileSync("/proc/self/status", "utf8"), /^NoNewPrivs:\\s+1$/m);
assert.equal(execFileSync("git", ["remote"], { encoding: "utf8" }), "");
if (phase === "install") fs.writeFileSync("/worker/home/install-ran", phase);
else assert.equal(fs.readFileSync("/worker/home/install-ran", "utf8"), "install");
console.log(phase + " ran in isolation");
if (fs.readFileSync("failure", "utf8").trim() === phase) process.exit(42);
`,
  );
  const controller = join(s.work, "scripts/mini-backup.mjs");
  mkdirSync(join(s.work, "scripts"));
  mkdirSync(join(s.work, "src"));
  writeFileSync(controller, readFileSync(script));
  writeFileSync(
    join(s.work, "src/repository.ts"),
    readFileSync(new URL("../src/repository.ts", import.meta.url)),
  );

  const fake = (name: string, contents: string) =>
    writeFileSync(join(bin, name), `#!${process.execPath}\n${contents}\n`, {
      mode: 0o755,
    });
  const ghLog = join(s.root, "gh-log");
  const escapeLog = join(s.root, "escaped");
  fake(
    "bun",
    `require("node:fs").appendFileSync(${JSON.stringify(escapeLog)}, "host bun ran"); process.exit(90);`,
  );
  fake(
    "npm",
    `require("node:fs").appendFileSync(${JSON.stringify(escapeLog)}, "host npm ran"); process.exit(90);`,
  );
  const run = (
    failure: string,
    extra: Record<string, string> = {},
    billingMerge = false,
  ) => {
    const head = (() => {
      write("failure", `${failure}\n`);
      return s.commit(failure);
    })();
    git(s.work, "push", "-q", "github", `+${head}:refs/pull/1/head`);
    fake(
      "gh",
      `
const fs = require("node:fs");
const assert = require("node:assert/strict");
assert.equal(process.env.GH_TOKEN, "fake-gh-token");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(ghLog)}, JSON.stringify(args) + "\\n");
if (args[0] === "pr" && args[1] === "view") {
  console.log(JSON.stringify({
    headRefOid: ${JSON.stringify(head)},
    baseRefName: "main",
    url: "https://github.com/luxagent-dev/lux/pull/1",
    statusCheckRollup: [{
      __typename: "CheckRun",
      name: "test",
      detailsUrl: "https://github.com/luxagent-dev/lux/actions/runs/1/job/2",
      status: "COMPLETED",
      conclusion: "FAILURE",
    }],
  }));
} else if (args[0] === "api" && args[1] === "repos/luxagent-dev/lux/check-runs/2/annotations") {
  console.log(JSON.stringify([{
    message: "The job was not started because recent account payments have failed or your spending limit needs to be increased.",
  }]));
} else if (args[0] === "api" && args[1] === "repos/luxagent-dev/lux/actions/jobs/2") {
  console.log('{"runner_id":0,"steps":[]}');
} else assert.equal(args[1], "repos/luxagent-dev/lux/statuses/${head}");
`,
    );
    git(s.work, "fetch", "-q", "github", "main");
    if (existsSync(ghLog)) rmSync(ghLog);
    const result = spawnSync(
      process.execPath,
      [
        realpathSync(controller),
        ...(billingMerge
          ? ["merge", "1"]
          : ["check", "1", "--remote", "github"]),
      ],
      {
        cwd: s.work,
        encoding: "utf8",
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          NODE_ENV: "test",
          GH_TOKEN: "fake-gh-token",
          OPERATOR_SENTINEL: "fake-secret",
          SSH_AUTH_SOCK: hostFile,
          DOCKER_HOST: "tcp://invalid.example:1234",
          HTTP_PROXY: "http://invalid.example:1234",
          ...extra,
        },
      },
    );
    assert.equal(existsSync(escapeLog), false);
    assert.ok(result.stdout, result.stderr);
    const receipt = JSON.parse(
      readFileSync(
        join(s.work, "test-results/mini-ci", `${head}.json`),
        "utf8",
      ),
    );
    assert.equal(
      result.status,
      failure === "none" ? 0 : 1,
      JSON.stringify(receipt.steps),
    );
    assert.equal(receipt.head, head);
    assert.equal(receipt.baseSha, base);
    assert.equal(receipt.passed, failure === "none");
    const calls = readFileSync(ghLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    if (billingMerge) {
      const summary = JSON.parse(result.stdout);
      assert.equal(summary.merged, false);
      assert.match(summary.reason, /Mac mini check failed/);
      assert.deepEqual(
        calls.map((args) => args.slice(0, 2)),
        [
          ["pr", "view"],
          ["api", "repos/luxagent-dev/lux/check-runs/2/annotations"],
          ["api", "repos/luxagent-dev/lux/actions/jobs/2"],
          ["pr", "view"],
          ["api", `repos/luxagent-dev/lux/statuses/${head}`],
        ],
      );
    } else {
      assert.equal(calls.length, 2);
      assert.deepEqual(calls[0].slice(0, 3), ["pr", "view", "1"]);
    }
    assert.ok(
      calls.at(-1).includes(`state=${receipt.passed ? "success" : "failure"}`),
    );
    return receipt.steps as {
      command: string;
      exitCode: number;
      outputTail: string;
    }[];
  };
  return { ...s, fake, run };
}

test("the controller isolates candidate steps and rejects unavailable or mounted workers", (t) => {
  const fixture = checkFixture(t);
  const log = join(fixture.root, "podman-log");
  const cleanMounts = join(fixture.root, "clean-mounts");
  fixture.fake(
    "podman",
    `
const assert = require("node:assert/strict");
const fs = require("node:fs");
assert.equal(process.env.GH_TOKEN, undefined);
assert.equal(process.env.DOCKER_HOST, undefined);
assert.equal(process.env.HTTP_PROXY, undefined);
const [command, ...options] = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, command + "\\n");
if (command === "image") {
  if (options.at(-1) === "missing") {
    console.error("no offline image");
    process.exit(1);
  }
  console.log("sha256:" + "1".repeat(64));
} else if (command === "create") {
  for (const flag of ["--pull=never", "--network=none", "--user=10001:10001", "--cap-drop=ALL",
    "--security-opt=no-new-privileges", "--read-only", "--no-healthcheck", "--http-proxy=false",
    "--image-volume=ignore", "--unsetenv-all", "--pid=private", "--ipc=private"]) {
    assert.ok(options.includes(flag), flag);
  }
  assert.ok(!options.some(arg => /^(--mount|--volume|--env|--privileged)/.test(arg)));
} else if (command === "inspect") {
  console.log(JSON.stringify(fs.existsSync(${JSON.stringify(cleanMounts)}) ? [] : [{ Type: "bind" }]));
} else if (command === "exec") {
  assert.equal(options[options.indexOf("--user") + 1], "10001:10001");
  const env = options.indexOf("/usr/bin/env");
  assert.equal(options[env + 1], "-i");
  let verb = env + 2;
  while (options[verb]?.includes("=")) verb++;
  const values = options.slice(env + 2, verb);
  assert.ok(values.includes("HOME=/worker/home"));
  assert.ok(values.every(value => !/TOKEN|SENTINEL|AUTH_SOCK|PROXY/.test(value)));
  const cmd = options.slice(verb);
  fs.appendFileSync(${JSON.stringify(log)}, cmd.join(" ") + "\\n");
  if (cmd.includes("/proc/self/mountinfo")) {
    console.log("11 0 0:1 / / ro - overlay overlay ro");
    console.log("12 11 0:2 / /worker rw - tmpfs tmpfs rw");
    console.log("13 11 0:3 / /tmp rw - tmpfs tmpfs rw");
    if (fs.existsSync(${JSON.stringify(cleanMounts)} + "-runtime")) {
      console.log("14 11 8:1 /operator /run/secrets rw - ext4 /dev/sda rw");
    }
  }
  if (cmd.includes("rev-parse")) console.log("b".repeat(40));
  if (cmd.includes("HEAD:package.json")) console.log('{"packageManager":"bun@1.5.0"}');
  if (cmd.includes("--version")) console.log("1.5.0");
  if (cmd.includes("index-pack")) assert.ok(fs.readFileSync(0).subarray(0, 4).equals(Buffer.from("PACK")));
} else assert.ok(["start", "rm"].includes(command), command);
`,
  );
  const unavailable = fixture.run("unavailable", {
    LUX_MINI_CHECK_IMAGE: "missing",
  });
  assert.match(unavailable[0]?.outputTail ?? "", /no offline image/);
  const mounted = fixture.run("mounted", { LUX_MINI_CHECK_IMAGE: "fixture" });
  assert.match(mounted[0]?.outputTail ?? "", /unexpected filesystem mount/);
  assert.equal(
    readFileSync(log, "utf8"),
    "image\nimage\ncreate\ninspect\nrm\n",
  );
  writeFileSync(cleanMounts, "");
  const steps = fixture.run("none", { LUX_MINI_CHECK_IMAGE: "fixture" });
  assert.deepEqual(
    steps.slice(1).map((step) => step.command),
    [
      "bun install --frozen-lockfile --offline",
      "bun run lint",
      "bun run check",
    ],
  );
  assert.match(readFileSync(log, "utf8"), /exec\nbun run check\nrm\n$/);
  writeFileSync(cleanMounts + "-runtime", "");
  const refused = fixture.run(
    "runtime-mount",
    { LUX_MINI_CHECK_IMAGE: "fixture" },
    true,
  );
  assert.match(refused[0]?.outputTail ?? "", /unexpected runtime mount/);
  assert.match(
    readFileSync(log, "utf8"),
    /exec\ncat \/proc\/self\/mountinfo\nrm\n$/,
  );
});

const integrationImage = process.env.LUX_MINI_TEST_FIXTURE_IMAGE;
test(
  "a real offline worker isolates install and checks and reports stage failures",
  { skip: !integrationImage },
  (t) => {
    const fixture = checkFixture(t);
    const env = { LUX_MINI_CHECK_IMAGE: integrationImage! };
    const passed = fixture.run("none", env);
    assert.match(passed[1]?.outputTail ?? "", /install ran in isolation/);
    assert.match(passed[2]?.outputTail ?? "", /lint ran in isolation/);
    assert.match(passed[3]?.outputTail ?? "", /check ran in isolation/);
    const install = fixture.run("install", env);
    assert.equal(install.length, 2);
    assert.notEqual(install[1]?.exitCode, 0);
    assert.match(install[1]?.outputTail ?? "", /install ran in isolation/);
    const check = fixture.run("lint", env, true);
    assert.deepEqual(
      check.map((step) => step.exitCode === 0),
      [true, true, false, true],
    );
    assert.match(check[2]?.outputTail ?? "", /lint ran in isolation/);
    assert.match(check[3]?.outputTail ?? "", /check ran in isolation/);
  },
);
