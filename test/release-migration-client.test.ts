// Failures: unsupported curl flags block promotion; an identity token enters
// arguments or receipts; temporary credentials remain after a failed request.
import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  readdir,
  rm,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

test("migration uses supported curl arguments and removes private headers on every result", async () => {
  const root = await mkdtemp(join(tmpdir(), "lux-migration-client-"));
  const token = "fixture.identity.signature";
  await mkdir(join(root, "bin"));
  await mkdir(join(root, "test-results"));
  await writeFile(
    join(root, "identity.mjs"),
    `globalThis.fetch = async () => new Response(JSON.stringify({value:${JSON.stringify(token)}}));`,
  );
  await writeFile(
    join(root, "bin/vercel"),
    `#!${process.execPath}
import assert from 'node:assert/strict';
import {readFile,stat,writeFile} from 'node:fs/promises';
const args=process.argv.slice(2);
assert(!args.includes('--config'),'vercel curl does not support --config');
assert(!args.some(a=>a.includes(${JSON.stringify(token)})));
const header=args[args.indexOf('--header')+1];
assert(header.startsWith('@'));
assert.equal((await stat(header.slice(1))).mode & 0o777,0o600);
assert.equal(await readFile(header.slice(1),'utf8'),'Authorization: Bearer ${token}\\nContent-Type: application/json\\n');
assert.equal(args[args.indexOf('--data')+1],JSON.stringify({sha:'a'.repeat(40)}));
await writeFile('invoked.json',JSON.stringify({args}));
if(process.env.RESULT==='failure') process.exit(22);
console.log(JSON.stringify({passed:true,sha:process.env.RESULT==='foreign'?'b'.repeat(40):'a'.repeat(40),runId:'123',runAttempt:'1',schemaVersion:38,storage:process.env.RESULT==='missing-storage'?undefined:{passed:process.env.RESULT!=='failed-storage'}}));
`,
    { mode: 0o755 },
  );
  const code = `import {migrateStagedDeployment} from ${JSON.stringify(resolve("scripts/release-migrate.mjs"))}; console.log(JSON.stringify(await migrateStagedDeployment('https://lux-fixture.vercel.app','a'.repeat(40))));`;
  try {
    for (const result of [
      "success",
      "failure",
      "foreign",
      "missing-storage",
      "failed-storage",
    ]) {
      const invocation = promisify(execFile)(
        process.execPath,
        [
          "--import",
          join(root, "identity.mjs"),
          "--input-type=module",
          "-e",
          code,
        ],
        {
          cwd: root,
          env: {
            ...process.env,
            PATH: `${join(root, "bin")}:${process.env.PATH}`,
            ACTIONS_ID_TOKEN_REQUEST_URL:
              "https://fixture.actions.githubusercontent.com/id",
            ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-fixture",
            GITHUB_RUN_ID: "123",
            GITHUB_RUN_ATTEMPT: "1",
            RESULT: result,
          },
          timeout: 10000,
        },
      );
      if (result === "success") {
        const { stdout, stderr } = await invocation;
        assert.equal(JSON.parse(stdout).schemaVersion, 38);
        assert(!stdout.includes(token) && !stderr.includes(token));
      } else await assert.rejects(invocation);
      assert.deepEqual(await readdir(join(root, "test-results")), []);
      assert(
        !(await readFile(join(root, "invoked.json"), "utf8")).includes(token),
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
