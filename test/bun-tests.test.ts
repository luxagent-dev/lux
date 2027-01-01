// Failures: `bun test` passes a file that Node's runner fails, a test file is
// skipped without a word, a failure loses its name, a child process that runs
// on Node in production runs on Bun in tests, or tests see a local .env.
import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { bunTestDurations } from "../scripts/bun-tests.mjs";

const planted = {
  "sub-test":
    'test("planted",async(t)=>{await t.test("inner",()=>assert.equal(1,2))});',
  "sub-test-not-awaited":
    'test("planted",(t)=>{void t.test("inner",async()=>{await wait(20);assert.equal(1,2)})});',
  rejection: 'test("planted",async()=>{await assert.rejects(async()=>{})});',
  "lost-rejection":
    'test("planted",async()=>{void Promise.reject(Error("lost"));await wait(30)});',
  "late-error":
    'test("planted",()=>{setTimeout(()=>{throw Error("late")},50)});',
  "late-child":
    'test("planted",()=>{execFile("sleep",["0.3"],()=>{throw Error("late")})});',
  "late-reply":
    'test("planted",async()=>{const server=createServer((_,reply)=>setTimeout(()=>{reply.end();server.close()},200)).listen(0);await once(server,"listening");void fetch(`http://127.0.0.1:${server.address().port}`).then(()=>{throw Error("late")})});',
  "late-rejection":
    'test("planted",()=>{setTimeout(()=>{void Promise.reject(Error("late"))},50)});',
  timeout: 'test("planted",{timeout:50},()=>wait(5000));',
  "clean-up": 'test("planted",(t)=>{t.after(()=>{throw Error("after")})});',
  loading: 'throw Error("loading");',
  unreadable: "const = ;",
  "no-tests": "",
  "exit-code": 'test("planted",()=>{process.exitCode=3});',
};
const passing = {
  "own-state":
    'test("fresh",async()=>{assert.equal(globalThis.leaked,undefined);globalThis.leaked=true;process.env.LEAKED="yes";});',
  "own-state-too":
    'test("fresh",async()=>{assert.equal(globalThis.leaked,undefined);assert.equal(process.env.LEAKED,undefined);globalThis.leaked=true;process.env.LEAKED="yes";});',
  "server-settings":
    'test("publisher",()=>{assert(!Object.keys(process.env).some(name=>name.startsWith("LUX_QA_")))})',
  "local-settings":
    'test("env",()=>{assert.equal(process.env.PLANTED_SETTING,undefined);assert.equal(execFileSync(process.execPath,["-p","process.env.PLANTED_SETTING"],{encoding:"utf8"}).trim(),"undefined")});',
  "node-children":
    'test("child",()=>{assert.equal(execFileSync(process.execPath,[...process.execArgv,"-p","typeof Bun"],{encoding:"utf8"}).trim(),"undefined")});',
};

test("every planted failure turns the unit suite red under Bun", async () => {
  const root = await mkdtemp(join(tmpdir(), "lux-bun-tests-"));
  try {
    await mkdir(join(root, "test"));
    await symlink(resolve("node_modules"), join(root, "node_modules"));
    await writeFile(join(root, "package.json"), '{"type":"module"}');
    await writeFile(join(root, ".env"), "PLANTED_SETTING=live");
    for (const [name, body] of Object.entries({ ...planted, ...passing }))
      await writeFile(
        join(root, `test/${name}.test.ts`),
        `import test from "node:test";import assert from "node:assert/strict";import {execFile,execFileSync} from "node:child_process";import {once} from "node:events";import {createServer} from "node:http";
const wait=(ms)=>new Promise((done)=>setTimeout(done,ms));
${body}\n`,
      );
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      LUX_QA_GITHUB_TOKEN: "offline-publisher",
    };
    for (const name of [
      "NODE_TEST_CONTEXT",
      "GITHUB_SHA",
      "DATABASE_URL",
      "LUX_TEST_DATABASE_URL",
      "LUX_TEST_DATABASE_NAMESPACE",
      "LUX_TEST_SHARD",
    ])
      delete env[name];
    const run = async (names: string[]) => {
      const { status, stdout, stderr } = spawnSync(
        process.execPath,
        [
          resolve("scripts/test-suite.mjs"),
          "unit",
          "--concurrency=3",
          ...names.map((name) => `test/${name}.test.ts`),
        ],
        { cwd: root, env, encoding: "utf8" },
      );
      const timings = JSON.parse(
        await readFile(join(root, "test-results/durations-unit.json"), "utf8"),
      ).files as { file: string; passed: boolean }[];
      return { status, timings, output: stdout + stderr };
    };
    // A single file inherits Bun's CLI flags, unlike parallel workers.
    const single = await run(["node-children"]);
    assert.equal(single.status, 0, single.output);
    const good = await run(Object.keys(passing));
    assert.equal(good.status, 0, good.output);
    assert.equal(good.timings.length, Object.keys(passing).length);
    const bad = await run(Object.keys(planted));
    assert.equal(bad.status, 1);
    for (const name of Object.keys(planted))
      assert.equal(
        bad.timings.find(({ file }) => file === `test/${name}.test.ts`)?.passed,
        false,
        `${name} was not reported.\n${bad.output}`,
      );
    // A failed release reruns the files named here, so none may be missing.
    const { failedTests } = JSON.parse(
      await readFile(join(root, "test-results/suite-unit.json"), "utf8"),
    ) as { failedTests: { file: string | null }[] };
    assert.deepEqual(
      [...new Set(failedTests.map(({ file }) => file))].sort(),
      Object.keys(planted)
        .map((name) => `test/${name}.test.ts`)
        .sort(),
    );
    assert.throws(
      () =>
        bunTestDurations(join(root, "test-results/suite-unit-bun.xml"), [
          "test/never-ran.test.ts",
        ]),
      /never-ran/,
    );
    // A passing neighbour must not hide a skipped test on either runner.
    for (const name of ["skip-bun", "verify-parallel"])
      await writeFile(
        join(root, `test/${name}.test.ts`),
        'import test from "node:test";test("ok",()=>{});test.skip("missing",()=>{});',
      );
    const nested = {
      "skip-caught": 'test("caught skip", t => { try { t.skip() } catch {} });',
      "skip-group":
        'describe("missing group", {skip:true}, () => test("inside",()=>{}));',
      "skip-inner":
        'test("outer", async t => await t.test("missing child", {skip:true}, ()=>{}));',
      "skip-runtime":
        'test("parent", async t => await t.test("runtime child", child=>child.skip()));',
    };
    for (const [name, body] of Object.entries(nested))
      await writeFile(
        join(root, `test/${name}.test.ts`),
        `import test,{describe} from "node:test";test("ok",()=>{});${body}`,
      );
    const names = [
      "skip-bun",
      "verify-parallel",
      ...Object.keys(nested),
    ].sort();
    delete env.LUX_RELEASE_TESTS;
    const local = await run(names);
    assert.equal(local.status, 0, local.output);
    env.LUX_RELEASE_TESTS = "true";
    const release = await run(names);
    assert.equal(release.status, 1, release.output);
    for (const message of [
      "test/skip-caught.test.ts: caught skip",
      "test/skip-group.test.ts: missing group",
      "test/skip-inner.test.ts: missing child",
      "test/skip-runtime.test.ts: parent > runtime child",
    ])
      assert.ok(release.output.includes(message), release.output);
    const skipped = JSON.parse(
      await readFile(join(root, "test-results/suite-unit.json"), "utf8"),
    );
    assert.equal(skipped.passed, false);
    assert.deepEqual(
      skipped.failedTests
        .map((failure: { file: string }) => failure.file)
        .sort(),
      names.map((name) => `test/${name}.test.ts`),
    );
    delete env.LUX_RELEASE_TESTS;
    // Cancelling while both runners work still cleans up and leaves a report.
    for (const name of ["slow", "verify-parallel"])
      await writeFile(
        join(root, `test/${name}.test.ts`),
        `import test from "node:test";import {writeFileSync} from "node:fs";
test("slow",async()=>{writeFileSync("${name}.started","");${name === "slow" ? 'process.on("SIGTERM",()=>{});' : ""}await new Promise((done)=>setTimeout(done,30000))});\n`,
      );
    await rm(join(root, "test-results/suite-unit.json"), { force: true });
    const cancelled = spawn(
      process.execPath,
      [
        resolve("scripts/test-suite.mjs"),
        "unit",
        "--concurrency=2",
        "test/slow.test.ts",
        "test/verify-parallel.test.ts",
      ],
      { cwd: root, env, stdio: "ignore" },
    );
    const exit = once(cancelled, "exit");
    const started = () =>
      ["slow", "verify-parallel"].every((name) =>
        existsSync(join(root, `${name}.started`)),
      );
    while (!started() && cancelled.exitCode === null)
      await new Promise((done) => setTimeout(done, 20));
    const asked = Date.now();
    cancelled.kill("SIGTERM");
    assert.equal((await exit)[0], 130);
    // The tests sleep for 30 seconds, and one ignores the signal.
    assert.ok(Date.now() - asked < 15_000, "The run did not stop.");
    const report = JSON.parse(
      await readFile(join(root, "test-results/suite-unit.json"), "utf8"),
    );
    assert.deepEqual(report.failedTests, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("scripts that run on Bun don't read a local .env", async () => {
  const root = await mkdtemp(join(tmpdir(), "lux-bun-env-"));
  try {
    await writeFile(
      join(root, "bunfig.toml"),
      await readFile(resolve("bunfig.toml")),
    );
    await writeFile(join(root, ".env"), "PLANTED_SETTING=live");
    await writeFile(
      join(root, "script.mjs"),
      "console.log(process.env.PLANTED_SETTING);",
    );
    const { stdout } = spawnSync("bun", ["script.mjs"], {
      cwd: root,
      encoding: "utf8",
    });
    assert.equal(stdout.trim(), "undefined");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
