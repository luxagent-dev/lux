// Failure cases: cleanup accepts a non-CI call or another workspace; macOS
// cleanup uses unsupported shell commands; foreign resources are removed;
// a shared machine is stopped; a job starts a second machine without need.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  copyFile,
  rm,
  realpath,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lux-ci-host-")));
  await mkdir(join(root, "scripts"));
  await mkdir(join(root, "bin"));
  const instance = `lux-local-${createHash("sha256").update(root).digest("hex").slice(0, 16)}`;
  const log = join(root, "calls.jsonl");
  const state = join(root, "machine.json");
  await writeFile(state, JSON.stringify({ running: false, busy: false }));
  await writeFile(
    join(root, "bin/podman"),
    `#!${process.execPath}
import fs from 'node:fs';
const args=process.argv.slice(2);fs.appendFileSync(process.env.CI_TEST_LOG,JSON.stringify(args)+'\\n');
if(args[0]==='--connection'){if(args[1]!=='lux-podman')process.exit(9);args.splice(0,2);}
const state=JSON.parse(fs.readFileSync(process.env.CI_TEST_STATE,'utf8'));
if(args[0]==='machine'){
 if(args[2]!=='lux-podman')process.exit(9);
 if(args[1]==='inspect')console.log(state.running?'running':'stopped');
 else if(args[1]==='start'){if(state.running)process.exit(9);state.running=true;}
 else if(args[1]==='stop'){if(state.busy)process.exit(9);state.running=false;}
 else if(args[1]==='ssh'){if(state.busy||!args.includes('fstrim'))process.exit(9);if(state.trimFailed)process.exit(7);}
 else process.exit(9);
 fs.writeFileSync(process.env.CI_TEST_STATE,JSON.stringify(state));
}else if(args[0]==='ps'&&args.includes('--filter')){
 if(!args.includes('label=lux_instance='+process.env.CI_TEST_INSTANCE))process.exit(9);
 console.log('owned-container');
}else if(args[0]==='ps'){
 if(state.busy)console.log('foreign-container');
}else if(args[0]==='volume'&&args[1]==='ls'){
 if(!args.includes('label=lux_instance='+process.env.CI_TEST_INSTANCE))process.exit(9);
 console.log('owned-volume');
}else if(args[0]==='network'&&args[1]==='ls'){
 if(!args.includes('label=lux_instance='+process.env.CI_TEST_INSTANCE))process.exit(9);
 console.log('owned-network');
}else if(args[0]==='image'&&args[1]==='exists'){process.exit(state.image?0:1);
}else if(args[0]==='image'&&args[1]==='rm'){
 if(!args.includes('--no-prune')){console.error('parent image is in use by another container');process.exit(2);}
 state.image=false;fs.writeFileSync(process.env.CI_TEST_STATE,JSON.stringify(state));
}else if(!['rm','volume','network'].includes(args[0]))process.exit(9);
`,
    { mode: 0o755 },
  );
  const env = {
    ...process.env,
    PATH: `${join(root, "bin")}:${process.env.PATH}`,
    GITHUB_ACTIONS: "true",
    GITHUB_WORKSPACE: root,
    RUNNER_OS: "macOS",
    RUNNER_TEMP: root,
    LUX_PODMAN_CONNECTION: "lux-podman",
    CI_TEST_LOG: log,
    CI_TEST_STATE: state,
    CI_TEST_INSTANCE: instance,
  };
  const run = async (name: string, args: string[] = [], overrides = {}) => {
    await copyFile(`scripts/${name}`, join(root, "scripts", name));
    return spawnSync("/bin/bash", [join(root, "scripts", name), ...args], {
      env: { ...env, ...overrides },
      encoding: "utf8",
      timeout: 10000,
    });
  };
  const calls = async (): Promise<string[][]> => {
    try {
      return (await readFile(log, "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  };
  return {
    root,
    state,
    run,
    calls,
    close: () => rm(root, { recursive: true, force: true }),
  };
}

test("CI cleanup removes only this job's resources on Linux and macOS", async () => {
  for (const RUNNER_OS of ["Linux", "macOS"]) {
    const f = await fixture();
    try {
      const result = await f.run("ci-clean-local.sh", [], { RUNNER_OS });
      assert.equal(result.status, 0, result.stderr);
      const calls = await f.calls();
      assert(
        calls.some(
          (args) => args.includes("owned-container") && args.includes("rm"),
        ),
      );
      assert(
        calls.some(
          (args) => args.includes("owned-volume") && args.includes("rm"),
        ),
      );
      assert(
        !calls.some((args) => args.some((arg) => arg.includes("foreign"))),
      );
    } finally {
      await f.close();
    }
  }
});

test("CI cleanup rejects other workspaces and non-CI calls before using Podman", async () => {
  for (const overrides of [
    { GITHUB_ACTIONS: "false" },
    { GITHUB_WORKSPACE: "/" },
    { RUNNER_OS: "Windows" },
  ]) {
    const f = await fixture();
    try {
      assert.notEqual(
        (await f.run("ci-clean-local.sh", [], overrides)).status,
        0,
      );
      assert.deepEqual(await f.calls(), []);
    } finally {
      await f.close();
    }
  }
});

test("CI image cleanup keeps a parent image used by another container", async () => {
  const f = await fixture();
  try {
    await writeFile(f.state, JSON.stringify({ running: true, image: true }));
    const result = await f.run("ci-clean-local.sh");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(await readFile(f.state, "utf8")).image, false);
  } finally {
    await f.close();
  }
});

test("CI build cleanup keeps source, data, and reports", async () => {
  const f = await fixture();
  try {
    for (const name of [
      "node_modules",
      "dist",
      ".next",
      "data",
      "test-results",
    ]) {
      await mkdir(join(f.root, name));
      await writeFile(join(f.root, name, "record"), "keep");
    }
    await writeFile(join(f.root, "worker.oci"), "rebuildable worker archive");
    const result = await f.run("ci-clean-local.sh", ["build"]);
    assert.equal(result.status, 0, result.stderr);
    for (const name of ["node_modules", "dist", ".next"])
      await assert.rejects(readFile(join(f.root, name, "record")), {
        code: "ENOENT",
      });
    await assert.rejects(readFile(join(f.root, "worker.oci")), {
      code: "ENOENT",
    });
    for (const name of ["data", "test-results"])
      assert.equal(
        await readFile(join(f.root, name, "record"), "utf8"),
        "keep",
      );
    assert.deepEqual(await f.calls(), []);
  } finally {
    await f.close();
  }
});

test("CI stops only a machine it started and keeps a machine that is in use", async () => {
  for (const initial of [
    { running: false, busy: false },
    { running: true, busy: false },
    { running: false, busy: true },
    { running: false, busy: false, trimFailed: true },
  ]) {
    const f = await fixture();
    try {
      await writeFile(f.state, JSON.stringify(initial));
      const start = await f.run("ci-podman-machine.sh", ["start"]);
      assert.equal(start.status, 0, start.stderr);
      const stop = await f.run("ci-podman-machine.sh", ["stop"]);
      assert.equal(stop.status, 0, stop.stderr);
      const calls = await f.calls();
      assert.equal(
        calls.some((args) => args.includes("start")),
        !initial.running,
      );
      assert.equal(
        calls.some((args) => args.includes("stop")),
        !initial.running && !initial.busy,
      );
      assert.equal(
        calls.some((args) => args.includes("fstrim")),
        !initial.running && !initial.busy,
      );
    } finally {
      await f.close();
    }
  }
});

test("CI rejects low disk space before a job starts", async () => {
  for (const free of [8 * 1024 * 1024, 1024 * 1024]) {
    const f = await fixture();
    try {
      await writeFile(
        join(f.root, "bin/df"),
        `#!/bin/bash\necho 'Filesystem 1024-blocks Used Available Capacity Mounted'\necho 'disk 20000000 1000000 ${free} 1% /'\n`,
        { mode: 0o755 },
      );
      const result = await f.run("ci-runner-admission.sh");
      assert.equal(result.status === 0, free >= 6 * 1024 * 1024, result.stderr);
      assert.deepEqual(await f.calls(), []);
    } finally {
      await f.close();
    }
  }
});

test("a full manual check includes database and UI checks for an unrelated file change", async () => {
  const f = await fixture();
  try {
    const git = (...args: string[]) => {
      const result = spawnSync(
        "git",
        [
          "-c",
          "user.name=CI test",
          "-c",
          "user.email=ci@local.invalid",
          "-c",
          "commit.gpgsign=false",
          "-c",
          "core.hooksPath=/dev/null",
          ...args,
        ],
        { cwd: f.root, encoding: "utf8" },
      );
      assert.equal(result.status, 0, result.stderr);
    };
    git("init");
    await writeFile(join(f.root, "notes.txt"), "one");
    git("add", "notes.txt");
    git("commit", "-m", "Initial note");
    await writeFile(join(f.root, "notes.txt"), "two");
    git("commit", "-am", "Change note");
    const script = join(f.root, "scripts/ci-preflight.mjs");
    await copyFile("scripts/ci-preflight.mjs", script);
    const output = join(f.root, "output");
    const result = spawnSync(process.execPath, [script, "--full"], {
      cwd: f.root,
      env: { ...process.env, GITHUB_OUTPUT: output },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(await readFile(output, "utf8"), "ui=true\ndatabase=true\n");
  } finally {
    await f.close();
  }
});
