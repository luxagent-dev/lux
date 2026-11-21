// Failure: agents cannot see the budget that blocks scheduled production, or
// status starts work instead of reading the authoritative queue and settings.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
for (const exhausted of [false, true])
  test(`agent release status reports ${exhausted ? "exhausted" : "available"} total acceptance budget`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "lux-release-status-"));
    const release = {
      owner: "previous",
      devSha: "dev",
      acceptanceReservedMicros: 100000,
      phase: "failed",
    };
    const state = {
      version: 1,
      entries: [
        {
          number: 1,
          devSha: "dev",
          phase: "failed",
          release: exhausted ? release : undefined,
        },
      ],
      release: null,
    };
    await writeFile(
      join(dir, "transport.mjs"),
      `
      import child from 'node:child_process';import{syncBuiltinESMExports}from'node:module';
      child.execFileSync=(cmd,args)=>{if(cmd!=='gh')throw Error('Unexpected command');
        if(args[0]==='api')return ${JSON.stringify(JSON.stringify(state))};
        if(args[0]==='variable'&&args[1]==='list')return JSON.stringify([{name:'LUX_BATCH_RELEASE_ENABLED',value:'true'},{name:'QUEUE_ACCEPTANCE_ALLOWANCE_CENTS',value:'10'}]);
        throw Error('Status attempted a mutation');};syncBuiltinESMExports();
    `,
    );
    try {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [
          "--import",
          join(dir, "transport.mjs"),
          new URL("../scripts/queue.mjs", import.meta.url).pathname,
          "release-status",
        ],
        { cwd: dir, env: process.env, timeout: 10000 },
      );
      const result = JSON.parse(stdout);
      assert.equal(result.enabled, true);
      assert.equal(result.admission.state, exhausted ? "held" : "ready");
      assert.equal(result.admission.usedMicros, exhausted ? 100000 : 0);
      assert.equal(result.latestBatch.number, 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
