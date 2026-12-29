// Failures: seeded ordering leaves the longest file last, reordering drops a
// file, or the recorded order disagrees with the real child execution. Unit
// files take turns without a database, or run together when they share one.
// The machine with a Firefox test does not get Firefox, or the others do.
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
    const first: string[][] = [];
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
      first.push(receipt.tasks);
    }
    assert.equal(first[0]!.length, 1);
    assert.deepEqual(first[0], first[1]);
    // Only the machine that runs the Firefox test installs Firefox.
    await writeFile(
      join(directory, tied[0]!),
      'import {\n  chromium,\n  firefox,\n} from "playwright";\nvoid [chromium, firefox];\n',
    );
    const bin = join(directory, "bin");
    await mkdir(bin);
    await writeFile(
      join(bin, "bash"),
      `#!/bin/sh\necho "$2" >> "${directory}/installed-$LUX_TEST_SHARD"\n`,
      { mode: 0o755 },
    );
    for (const shard of ["1", "2"])
      execFileSync(
        process.execPath,
        [resolve("scripts/test-suite.mjs"), "browser", ...tied],
        {
          cwd: directory,
          env: {
            ...env,
            PATH: `${bin}:${process.env.PATH}`,
            LUX_TEST_SHARD: shard,
            LUX_TEST_SHARDS: "2",
          },
          stdio: "pipe",
        },
      );
    const [owner, other] = first[0]![0] === tied[0] ? ["1", "2"] : ["2", "1"];
    assert.equal(
      await readFile(join(directory, `installed-${owner}`), "utf8"),
      "firefox\n",
    );
    await assert.rejects(readFile(join(directory, `installed-${other}`)), {
      code: "ENOENT",
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("unit files run together unless they would share one database", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-test-turns-"));
  try {
    execFileSync("git", ["init", "--quiet"], { cwd: directory });
    await mkdir(join(directory, "test"));
    await symlink(resolve("node_modules"), join(directory, "node_modules"));
    await writeFile(join(directory, "package.json"), '{"type":"module"}');
    // Each file waits for the other to start, so it sees whether they overlap.
    const files = ["test/first.test.ts", "test/second.test.ts"];
    for (const [index, file] of files.entries())
      await writeFile(
        join(directory, file),
        `import {access,appendFile,writeFile} from 'node:fs/promises';
import {setTimeout} from 'node:timers/promises';
import test from 'node:test';
test('sample',()=>{});
await writeFile('started-${index}','');
let together=false;
for(let i=0;i<(process.env.DATABASE_URL?5:200)&&!together;i++){together=await access('started-${1 - index}').then(()=>true,()=>false);if(!together)await setTimeout(50);}
await appendFile('overlap.txt',together?'yes ':'no ');`,
      );
    for (const [database, overlap, workers] of [
      [undefined, "yes yes ", 2],
      ["postgresql://127.0.0.1:1/shared", "no yes ", 1],
    ] as const) {
      for (const name of ["started-0", "started-1", "overlap.txt"])
        await rm(join(directory, name), { force: true });
      const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: database };
      for (const name of [
        "NODE_TEST_CONTEXT",
        "GITHUB_SHA",
        "LUX_TEST_DATABASE_URL",
        "LUX_TEST_SHARD",
        ...(database ? [] : ["DATABASE_URL"]),
      ])
        delete env[name];
      execFileSync(
        process.execPath,
        [
          resolve("scripts/test-suite.mjs"),
          "unit",
          "--concurrency=2",
          ...files,
        ],
        { cwd: directory, env, stdio: "pipe" },
      );
      assert.equal(
        await readFile(join(directory, "overlap.txt"), "utf8"),
        overlap,
      );
      const receipt = JSON.parse(
        await readFile(join(directory, "test-results/suite-unit.json"), "utf8"),
      );
      assert.equal(receipt.concurrency, workers);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
