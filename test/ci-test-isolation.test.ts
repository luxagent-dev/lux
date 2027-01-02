// Failures: concurrent files share database locks, failure is swallowed, cleanup
// drops the source database, finished files retain databases, or an interrupted
// suite leaves temporary databases. Hosted files must also isolate their schema;
// explicit concurrency must win over an environment default. A database the server
// is still creating when the suite is cancelled must not outlive the clean-up.
import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  realpath,
  rm,
  symlink,
  access,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { Pool } from "pg";
import { nodeTestFiles } from "../scripts/bun-tests.mjs";

for (const kind of ["unit", "hosted"])
  test(
    `the real ${kind} suite isolates database locks and removes databases after success and failure`,
    {
      skip: !process.env.LUX_TEST_DATABASE_URL,
    },
    async () => {
      const extension = kind === "unit" ? ".test.ts" : ".ts";
      const root = await mkdtemp(join(tmpdir(), "lux-ci-isolation-"));
      execFileSync("git", ["init", "--quiet"], { cwd: root });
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
        { cwd: root },
      );
      await mkdir(join(root, "test"));
      await symlink(resolve("node_modules"), join(root, "node_modules"));
      await writeFile(join(root, "package.json"), '{"type":"module"}');
      const source = process.env.LUX_TEST_DATABASE_URL!;
      const admin = new Pool({ connectionString: source });
      try {
        for (const name of ["first", "second"])
          await writeFile(
            join(root, `test/${name}${extension}`),
            `
import test from 'node:test';
import assert from 'node:assert/strict';
import {Pool} from 'pg';
import {writeFile, rename, access} from 'node:fs/promises';
import {setTimeout} from 'node:timers/promises';
test('${name}', async () => {
  const pool = new Pool({connectionString: process.env.LUX_TEST_DATABASE_URL});
  try {
    const start = Date.now();
    const {rows:[row]} = await pool.query("SELECT current_database() AS name, pg_try_advisory_lock(87654321) AS locked");
    assert.equal(row.locked, true);
    assert.equal((await pool.query("SELECT to_regclass('public.lux_records') AS name")).rows[0].name, null, 'Each fixture owns its schema initialization');
    await writeFile('${name}.ready.tmp', JSON.stringify({name:row.name}));
    await rename('${name}.ready.tmp', '${name}.ready');
    const deadline = Date.now() + 5000;
    while (!(await access('${name === "first" ? "second" : "first"}.ready').then(() => true, () => false))) {
      assert(Date.now() < deadline, 'Other file did not start concurrently');
      await setTimeout(10);
    }
    await pool.query(process.env.DELIBERATE_CI_CANCEL ? 'SELECT pg_sleep(30)' : 'SELECT pg_sleep(0.5)');
    await writeFile('${name}.json', JSON.stringify({name:row.name,start,end:Date.now()}));
    assert(!process.env.DELIBERATE_CI_FAILURE || '${name}' !== 'second', 'Deliberate failure');
  } finally { await pool.end(); }
});`,
          );
        await writeFile(
          join(root, `test/checker${extension}`),
          `
import test from 'node:test';
import assert from 'node:assert/strict';
import {Pool} from 'pg';
import {writeFile} from 'node:fs/promises';
test('finished files release their databases before another file starts', async () => {
  const pool = new Pool({connectionString: process.env.LUX_TEST_DATABASE_URL});
  try {
    const {rows} = await pool.query('SELECT datname FROM pg_database WHERE starts_with(datname, $1)', [process.env.LUX_TEST_DATABASE_NAMESPACE]);
    await writeFile('checker.json', JSON.stringify(rows));
    assert(rows.length <= 2, 'Finished files retained their databases');
  } finally { await pool.end(); }
});`,
        );
        for (const outcome of ["pass", "fail", "cancel"]) {
          const failure = outcome === "fail";
          for (const name of ["first", "second"])
            await rm(join(root, `${name}.ready`), { force: true });
          const env: NodeJS.ProcessEnv = {
            ...process.env,
            LUX_TEST_CONCURRENCY: kind === "hosted" ? "1" : "2",
            LUX_TEST_SEED: "2",
            DELIBERATE_CI_FAILURE: failure ? "1" : "",
            DELIBERATE_CI_CANCEL: outcome === "cancel" ? "1" : "",
          };
          delete env.NODE_TEST_CONTEXT;
          // Temporary test files have no checked release source.
          delete env.GITHUB_SHA;
          const child = spawn(
            process.execPath,
            [
              resolve("scripts/test-suite.mjs"),
              kind,
              ...(kind === "hosted" ? ["--concurrency=2"] : []),
              `test/first${extension}`,
              `test/second${extension}`,
              `test/checker${extension}`,
            ],
            { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] },
          );
          let output = "";
          child.stdout.on("data", (chunk) => {
            output += chunk;
          });
          child.stderr.on("data", (chunk) => {
            output += chunk;
          });
          const exit = new Promise((resolve) => child.once("exit", resolve));
          if (outcome === "cancel") {
            const deadline = Date.now() + 10000;
            while (
              !(
                await Promise.all(
                  ["first", "second"].map((name) =>
                    access(join(root, `${name}.ready`)).then(
                      () => true,
                      () => false,
                    ),
                  ),
                )
              ).every(Boolean)
            ) {
              assert(
                Date.now() < deadline,
                "Both files must start before cancellation",
              );
              await setTimeout(10);
            }
            child.kill("SIGTERM");
          }
          const code = await exit;
          assert.equal(
            code,
            outcome === "cancel" ? 130 : failure ? 1 : 0,
            output,
          );
          const first = JSON.parse(
            await readFile(
              join(root, outcome === "cancel" ? "first.ready" : "first.json"),
              "utf8",
            ),
          );
          const second = JSON.parse(
            await readFile(
              join(root, outcome === "cancel" ? "second.ready" : "second.json"),
              "utf8",
            ),
          );
          assert.notEqual(first.name, second.name);
          if (outcome !== "cancel") {
            const live = JSON.parse(
              await readFile(join(root, "checker.json"), "utf8"),
            );
            assert(live.length <= 2, "Only active files may retain databases");
          }
          if (outcome !== "cancel")
            assert(
              Math.max(first.start, second.start) <
                Math.min(first.end, second.end),
              "Files must actually overlap",
            );
          const names = (
            await admin.query(
              "SELECT datname FROM pg_database WHERE datname=ANY($1::text[])",
              [[first.name, second.name]],
            )
          ).rows;
          assert.deepEqual(names, []);
          const receipt = JSON.parse(
            await readFile(
              join(root, `test-results/suite-${kind}.json`),
              "utf8",
            ),
          );
          assert.equal(receipt.passed, outcome === "pass");
          assert.equal(receipt.sourceSha, null);
          assert.equal(receipt.databasesRemoved, true);
          assert.equal(receipt.concurrency, 2);
          assert.equal(receipt.seed, 2);
          if (failure)
            assert(
              receipt.failedTests.some(
                (failed: { file: string; name: string }) =>
                  failed.file === `test/second${extension}` &&
                  failed.name === "second",
              ),
              "A failed suite must preserve the test and source file",
            );
          if (outcome !== "fail") assert.deepEqual(receipt.failedTests, []);
          assert.equal(
            (await admin.query("SELECT current_database() AS name")).rows[0]
              .name,
            new URL(source).pathname.slice(1),
          );
        }
      } finally {
        await admin.end();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

test(
  "a cancelled suite removes a database that is still being created",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "lux-ci-creating-"));
    const admin = new Pool({
      connectionString: process.env.LUX_TEST_DATABASE_URL,
    });
    const blocker = await admin.connect();
    const creating = async () =>
      (
        await admin.query<{ query: string }>(
          "SELECT query FROM pg_stat_activity WHERE pid = ANY(SELECT pid FROM pg_locks WHERE NOT granted) AND query LIKE 'CREATE DATABASE lux_test_ci_%'",
        )
      ).rows.map(({ query }) => query.split(" ")[2]!);
    try {
      execFileSync("git", ["init", "--quiet"], { cwd: root });
      await mkdir(join(root, "test"));
      await symlink(resolve("node_modules"), join(root, "node_modules"));
      await writeFile(join(root, "package.json"), '{"type":"module"}');
      await writeFile(
        join(root, "test/slow.test.ts"),
        "import test from 'node:test'; test('slow', () => {});",
      );
      // The lock below also holds up other test files that start meanwhile. A
      // database's name ends with its file's hash, which tells them apart.
      const own = createHash("sha256")
        .update(join(await realpath(root), "test/slow.test.ts"))
        .digest("hex")
        .slice(0, 16);
      // Creating a database writes this table, so it waits here.
      await blocker.query("BEGIN");
      await blocker.query("LOCK TABLE pg_database IN SHARE MODE");
      const env: NodeJS.ProcessEnv = { ...process.env };
      delete env.NODE_TEST_CONTEXT;
      delete env.GITHUB_SHA;
      const child = spawn(
        process.execPath,
        [resolve("scripts/test-suite.mjs"), "unit", "test/slow.test.ts"],
        { cwd: root, env, stdio: "ignore" },
      );
      const exit = new Promise((done) => child.once("exit", done));
      let name: string | undefined;
      const deadline = Date.now() + 20000;
      while (!name) {
        assert(Date.now() < deadline, "The suite must start its database");
        await setTimeout(20);
        name = (await creating()).find((found) => found.endsWith(own));
      }
      child.kill("SIGTERM");
      const code = await exit;
      await blocker.query("ROLLBACK");
      while ((await creating()).includes(name)) await setTimeout(20);
      await setTimeout(500);
      assert.equal(code, 130);
      assert.deepEqual(
        (
          await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [
            name,
          ])
        ).rows,
        [],
      );
      assert.equal(
        JSON.parse(
          await readFile(join(root, "test-results/suite-unit.json"), "utf8"),
        ).databasesRemoved,
        true,
      );
    } finally {
      blocker.release();
      await admin.end();
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "a database run with long and short files keeps the coverage of both",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "lux-ci-coverage-"));
    const { unit } = JSON.parse(
      await readFile(resolve("scripts/ci-test-durations.json"), "utf8"),
    ) as { unit: Record<string, number> };
    const long = Object.entries(unit).find(
      ([file, time]) => time >= 15_000 && !nodeTestFiles.includes(file),
    )?.[0];
    assert(long);
    try {
      await mkdir(join(root, "test"));
      await symlink(resolve("node_modules"), join(root, "node_modules"));
      await writeFile(join(root, "package.json"), '{"type":"module"}');
      for (const [name, file] of [
        ["long", long],
        ["short", "test/short.test.ts"],
      ] as const) {
        await writeFile(
          join(root, `${name}.ts`),
          `export const ${name} = () => 1;\n`,
        );
        await writeFile(
          join(root, file),
          `import test from "node:test";import {${name}} from "../${name}.ts";test("${name}",()=>{${name}()});\n`,
        );
      }
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        LUX_FEEDBACK_COVERAGE: "1",
      };
      delete env.NODE_TEST_CONTEXT;
      delete env.GITHUB_SHA;
      execFileSync(
        process.execPath,
        [
          resolve("scripts/test-suite.mjs"),
          "unit",
          "--concurrency=2",
          long,
          "test/short.test.ts",
        ],
        { cwd: root, env, stdio: "pipe" },
      );
      const report = await readFile(
        join(root, "test-results/coverage/lcov.info"),
        "utf8",
      );
      assert.match(report, /^SF:long\.ts$/m);
      assert.match(report, /^SF:short\.ts$/m);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
