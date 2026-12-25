// Failures: `bun test` passes a file that Node's runner fails, a test file is
// skipped without a word, a failure loses its name, or a child process that
// runs on Node in production runs on Bun in tests.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
  "late-rejection":
    'test("planted",()=>{setTimeout(()=>{void Promise.reject(Error("late"))},50)});',
  timeout: 'test("planted",{timeout:50},()=>wait(5000));',
  "clean-up": 'test("planted",(t)=>{t.after(()=>{throw Error("after")})});',
  loading: 'throw Error("loading");',
  "exit-code": 'test("planted",()=>{process.exitCode=3});',
};
const passing = {
  "own-state":
    'test("fresh",async()=>{assert.equal(globalThis.leaked,undefined);globalThis.leaked=true;process.env.LEAKED="yes";});',
  "own-state-too":
    'test("fresh",async()=>{assert.equal(globalThis.leaked,undefined);assert.equal(process.env.LEAKED,undefined);globalThis.leaked=true;process.env.LEAKED="yes";});',
  "node-children":
    'test("child",()=>{assert.equal(execFileSync(process.execPath,["-p","typeof Bun"],{encoding:"utf8"}).trim(),"undefined")});',
};

test("every planted failure turns the unit suite red under Bun", async () => {
  const root = await mkdtemp(join(tmpdir(), "lux-bun-tests-"));
  try {
    await mkdir(join(root, "test"));
    await symlink(resolve("node_modules"), join(root, "node_modules"));
    await writeFile(join(root, "package.json"), '{"type":"module"}');
    for (const [name, body] of Object.entries({ ...planted, ...passing }))
      await writeFile(
        join(root, `test/${name}.test.ts`),
        `import test from "node:test";import assert from "node:assert/strict";import {execFileSync} from "node:child_process";
const wait=(ms)=>new Promise((done)=>setTimeout(done,ms));
${body}\n`,
      );
    const env: NodeJS.ProcessEnv = { ...process.env };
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
    assert.throws(
      () =>
        bunTestDurations(join(root, "test-results/suite-unit-bun.xml"), [
          "test/never-ran.test.ts",
        ]),
      /never-ran/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
