// Failure cases: a retry loses the paid run receipt, creates a second attempt,
// or accepts a receipt from another release owner or source.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rename, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { ciStore } from "./ci-store-fixture.ts";

test("a release retry restores its original paid-run and deployment receipts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-recover-")),
    hook = join(directory, "transport.mjs");
  const sha = "a".repeat(40),
    mainSha = "b".repeat(40);
  await writeFile(
    hook,
    `import{createRequire,syncBuiltinESMExports}from'node:module';const require=createRequire(import.meta.url),fs=require('node:fs'),path=require('node:path');globalThis.fetch=async(input)=>String(input).includes('/git/ref/')?Response.json({object:{sha:'state'}}):String(input).includes('/contents/')?Response.json({content:Buffer.from(JSON.stringify({version:1,entries:[],release:{owner:'123',sha:'${sha}',mainSha:'${mainSha}',tree:'tree',integrationRunId:10}})).toString('base64')}):Response.json({artifacts:[{id:1,name:'queue-production-123-1',expired:false}]});syncBuiltinESMExports();`,
  );
  const evidence = (queueOwner: string) =>
    ciStore(directory, {
      "123/queue-production-123-1": {
        "release-receipt.json": {
          sha,
          mainSha,
          queueOwner,
          checkRunId: 10,
          tree: "tree",
          url: "https://lux-selected.vercel.app",
          execution: "openai_hosted",
        },
        "release-acceptance.json": {
          sha,
          runId: "existing-paid-run",
          balanceBeforeMicros: 1000000,
        },
      },
    });
  const foreign = await evidence("other"),
    store = await evidence("123");
  const run = (extra = {}) =>
    promisify(execFile)(
      process.execPath,
      [
        "--import",
        hook,
        fileURLToPath(new URL("../scripts/queue-recover.mjs", import.meta.url)),
      ],
      {
        cwd: directory,
        env: {
          ...process.env,
          GITHUB_RUN_ID: "123",
          GITHUB_RUN_ATTEMPT: "2",
          QUEUE_INTEGRATION_RUN_ID: "10",
          RELEASE_SHA: sha,
          RELEASE_MAIN_SHA: mainSha,
          GH_TOKEN: "read",
          GITHUB_OUTPUT: join(directory, "output"),
          LUX_CI_STORE: store,
          ...extra,
        },
        timeout: 10000,
      },
    );
  try {
    await assert.rejects(run({ LUX_CI_STORE: foreign }));
    // A matching legacy bundle in the PR-writable store cannot resume a run.
    const trusted = store + "-control/runs";
    await rename(trusted, join(store, "runs"));
    await assert.rejects(run(), /No durable receipt/);
    await rename(join(store, "runs"), trusted);
    await run();
    assert.equal(
      JSON.parse(
        await readFile(join(directory, "release-acceptance.json"), "utf8"),
      ).runId,
      "existing-paid-run",
    );
    assert.match(
      await readFile(join(directory, "output"), "utf8"),
      /recovered=true/,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
