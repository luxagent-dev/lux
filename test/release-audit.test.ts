// Lost receipts must not be replaced by invented success. A read-only audit
// may close a failed lease only with source-bound cleanup and stable usage.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
test("the lost-receipt audit checks live production and cleanup using GET requests only", async () => {
  for (const failure of [
    "none",
    "unrelated-worker",
    "discord-service",
    "unknown-service",
    "discord-release-worker",
    "superseded",
    "source",
    "active",
    "cleanup",
    "cost",
    "machines",
    "missing",
  ]) {
    const dir = await mkdtemp(join(tmpdir(), "lux-audit-"));
    try {
      await writeFile(
        join(dir, "transport.mjs"),
        `
 import assert from 'node:assert/strict';import {createRequire,syncBuiltinESMExports}from'node:module';
 import {GithubQueue}from${JSON.stringify(new URL("../scripts/queue-github.mjs", import.meta.url).href)};
 const require=createRequire(import.meta.url);require('node:timers/promises').setTimeout=async()=>{};syncBuiltinESMExports();
 const release={owner:'123',sha:'a'.repeat(40),mainSha:'b'.repeat(40),tree:'c'.repeat(40),integrationRunId:10};
 GithubQueue.prototype.load=async()=>({release});GithubQueue.prototype.api=async(path)=>path.startsWith('/actions/')?{status:'${failure === "active" ? "in_progress" : "completed"}'}:{status:'identical'};
 let costs=0;globalThis.fetch=async(input,options={})=>{
 assert.equal(options.method||'GET','GET');const u=new URL(input);
 if(u.origin==='https://api.vercel.com')return Response.json(u.pathname.includes('/aliases/')?{projectId:'project',deploymentId:'deployment'}:{id:'deployment',projectId:'project',readyState:'READY',meta:{luxMainSha:'${failure === "source" ? "d" : "b"}'.repeat(40),luxSourceSha:'${failure === "superseded" ? "e" : "a"}'.repeat(40)}});
 if(u.origin==='https://api.machines.dev')return Response.json(${failure === "machines" ? '[{id:"still-running",config:{metadata:{lux_run:"run"}}}]' : failure === "unrelated-worker" ? '[{id:"customer-worker",config:{metadata:{lux_run:"another-run"}}}]' : failure === "discord-service" ? '[{id:"discord",config:{metadata:{lux_service:"discord"}}}]' : failure === "unknown-service" ? '[{id:"unknown",config:{metadata:{lux_service:"unknown"}}}]' : failure === "discord-release-worker" ? '[{id:"worker",config:{metadata:{lux_service:"discord",lux_run:"run"}}}]' : "[]"});
 assert.equal(u.origin,'https://luxagent.dev');const path=u.pathname.replace('/api/v1','');
 if(path==='/tests')return Response.json(${failure === "missing" ? "[]" : "[{id:'test',name:'release-'+'a'.repeat(40)}]"});
 if(path==='/tests/test')return Response.json({cleanupComplete:${failure !== "cleanup"},runs:[{run:{id:'run'},cleanupComplete:true,worker:{state:'retired'},sessions:[{closed:true}],resources:[]}]});
 if(path==='/runs/run/cost')return Response.json({meteringUnknown:false,totalEstimatedMicros:${failure === "cost" ? "++costs" : "25"},prepaid:{settledAt:'now',chargedMicros:25}});
 throw Error('Unexpected request '+path);
 };`,
      );
      const run = () =>
        promisify(execFile)(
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
              GH_TOKEN: "read",
              GITHUB_RUN_ID: "456",
              LUX_RELEASE_API_TOKEN: "lux_test",
              FLY_APP: "lux-test",
              FLY_API_TOKEN: "fly",
              VERCEL_TOKEN: "vercel",
              VERCEL_ORG_ID: "team",
              VERCEL_PROJECT_ID: "project",
            },
            timeout: 10000,
          },
        );
      if (
        ["none", "unrelated-worker", "discord-service", "superseded"].includes(
          failure,
        )
      ) {
        await run();
        const audit = JSON.parse(
          await readFile(join(dir, "release-cleanup-audit.json"), "utf8"),
        );
        assert.equal(audit.cleanupComplete, true);
        assert.equal(audit.passed, false);
        assert.equal(audit.owner, "123");
        assert.equal(audit.auditRunId, "456");
        if (failure === "superseded")
          assert.equal(audit.deployedSourceSha, "e".repeat(40));
      } else await assert.rejects(run());
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});
