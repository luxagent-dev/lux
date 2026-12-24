import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const execute = promisify(execFile);
for (const known of [true, false])
  test(`read-only release diagnostics ${known ? "retain the completed acceptance outcome" : "reject unrelated run IDs"}`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "lux-release-diagnostics-"));
    const id = "71933c11-ae05-49af-b61f-f508a6019d1b";
    const sha = "a".repeat(40);
    const state = {
      version: 1,
      entries: known ? [{ release: { sha, acceptance: { runId: id } } }] : [],
      release: null,
    };
    await writeFile(
      join(dir, "transport.mjs"),
      `
    import assert from 'node:assert/strict';
    import {writeFileSync} from 'node:fs';
    const calls=[];
    globalThis.fetch=async(url,init={})=>{
      assert.equal(init.method||'GET','GET');calls.push(String(url));writeFileSync('calls.json',JSON.stringify(calls));
      const path=new URL(url).pathname;
      if(path.endsWith('/git/ref/heads/lux-queue-state'))return Response.json({object:{sha:'${sha}'}});
      if(path.endsWith('/contents/state.json'))return Response.json({content:'${Buffer.from(JSON.stringify(state)).toString("base64")}'});
      if(path==='/api/v1/runs/${id}')return Response.json({run:{id:'${id}',state:'stopped',stopReason:'Time limit reached',createdAt:'2026-11-26T00:00:00Z',vanillaStartedAt:'2026-11-26T00:00:45Z',snapshot:{agent:{name:'release-${sha}'}}},events:[{message:'Hosted sandbox was removed.'}],evidence:[]});
      if(path.endsWith('/cost'))return Response.json({totalEstimatedMicros:42000,meteringUnknown:false});
      if(path.endsWith('/trace'))return Response.json({entries:[{text:'Public homepage observation'}]});
      throw Error('Unexpected diagnostic operation '+url);
    };
  `,
    );
    try {
      const promise = execute(
        process.execPath,
        [
          "--import",
          join(dir, "transport.mjs"),
          new URL("../scripts/release-audit.mjs", import.meta.url).pathname,
        ],
        {
          cwd: dir,
          env: {
            ...process.env,
            GH_TOKEN: "test-token",
            GITHUB_REPOSITORY: "luxagent-dev/lux",
            RELEASE_DIAGNOSTIC_RUN_ID: id,
            LUX_RELEASE_API_TOKEN: "lux_test_diagnostic_only",
          },
          timeout: 10000,
        },
      );
      if (known) {
        await promise;
        const result = JSON.parse(
          await readFile(join(dir, "release-cleanup-audit.json"), "utf8"),
        );
        assert.equal(result.readOnly, true);
        assert.equal(result.run.stopReason, "Time limit reached");
        assert.equal(result.cost.totalEstimatedMicros, 42000);
        assert.equal(result.trace.entries.length, 1);
        assert(!JSON.stringify(result).includes("lux_test_diagnostic_only"));
      } else {
        await assert.rejects(promise);
        const calls = JSON.parse(
          await readFile(join(dir, "calls.json"), "utf8"),
        );
        assert(
          calls.every((url: string) =>
            url.startsWith("https://api.github.com/"),
          ),
        );
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
