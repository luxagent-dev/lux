import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

test("production acceptance stops one bounded run, returns credits, and cleans up on failure", async () => {
  // Failures: elapsed promotion time is ignored, old/invalid/future receipts bypass
  // the drain, shortening admission removes final billing stability, or a finished
  // blocked run is polled indefinitely or receives an invalid stop command.
  for (const payment of ["customer_key"])
    for (const failure of [
      "none",
      "recent-promotion",
      "drained-promotion",
      "invalid-promotion",
      "future-promotion",
      "evidence",
      "execution",
      "session",
      "workers",
      "heading",
      "screenshot",
      "blocker",
      "finished-blocker",
      "finished-without-output",
    ]) {
      const fail = [
        "evidence",
        "execution",
        "session",
        "workers",
        "heading",
        "screenshot",
        "blocker",
        "finished-blocker",
        "finished-without-output",
      ].includes(failure);
      const now = Date.parse("2026-11-26T12:00:00Z");
      const age =
        failure === "recent-promotion"
          ? 20000
          : failure === "drained-promotion"
            ? 140000
            : failure === "future-promotion"
              ? -20000
              : undefined;
      const expectedDrain =
        age === undefined || age < 0 ? 70000 : Math.max(0, 70000 - age);
      const dir = await mkdtemp(join(tmpdir(), "lux-acceptance-"));
      const sha = "a".repeat(40),
        hook = join(dir, "transport.mjs");
      await writeFile(
        join(dir, "release-receipt.json"),
        JSON.stringify({
          sha,
          canonicalVerified: true,
          ...(age !== undefined
            ? { promotedAt: new Date(now - age).toISOString() }
            : failure === "invalid-promotion"
              ? { promotedAt: "invalid" }
              : {}),
          canonicalURL: "https://luxagent.dev",
          url: "https://lux-checked-gholtzaps-projects.vercel.app",
          execution: "openai_hosted",
        }),
      );
      await writeFile(
        hook,
        `
import assert from 'node:assert/strict';import{createRequire,syncBuiltinESMExports}from'node:module';
import {agentSchema} from ${JSON.stringify(fileURLToPath(new URL("../src/domain.ts", import.meta.url)))};
import {nativePolicyError} from ${JSON.stringify(fileURLToPath(new URL("../src/native-execution.ts", import.meta.url)))};
const require=createRequire(import.meta.url);require('node:timers/promises').setTimeout=async(ms)=>{if(!started)drainWaited+=ms;else if(cleaned)stableWaited+=ms;else if(${["finished-blocker", "finished-without-output"].includes(failure)})throw Error('Do not keep polling a finished run')};syncBuiltinESMExports();
let started=false,stopped=false,cleaned=false,balanceReads=0,drainWaited=0,stableWaited=0,savedAgent;
Date.now=()=>${now};
globalThis.fetch=async(input,options={})=>{
 const url=new URL(input),path=url.pathname.replace('/api/v1',''),body=options.body&&JSON.parse(options.body);
 const send=value=>Response.json(value);
 if(url.origin==='https://api.machines.dev')return send(${failure === "workers" ? "[{state:'stopped',config:{metadata:{lux_run:'legacy'}}}]" : "[]"});
 if(path==='/account/openai-key'){assert.equal(process.env.LUX_RELEASE_PAYMENT_METHOD,'customer_key');return send({configured:true,validated:true,managed:false});}
 if(path==='/account/billing'){assert.equal(process.env.LUX_RELEASE_PAYMENT_METHOD,'prepaid');return send({availableUsdMicros:balanceReads++?975000:1000000});}
 if(path==='/tests'&&options.method==='POST')return send({id:'test',project:{id:'project'}});
 if(path==='/agents'&&options.method==='POST'){savedAgent=agentSchema.parse(body);assert.equal(nativePolicyError(savedAgent),undefined,'Acceptance must use the supported hosted policy');assert.equal(body.maxCostCents,25);assert.equal(body.maxMinutes,5);assert.equal(body.intervalMinutes,0);return send({id:'agent'});}
 if(path==='/agents/agent/preflight'){assert.equal(body.paymentMethod,process.env.LUX_RELEASE_PAYMENT_METHOD);return send({ready:true});}
 if(path==='/agents/agent/runs'){assert.equal(drainWaited,${expectedDrain},'Wait only for the remaining cron drain');assert(!started);started=true;return send({id:'run'});}
 if(path==='/runs/run/control'){assert.equal(${["finished-blocker", "finished-without-output"].includes(failure)},false,'Do not stop an already finished run');assert.equal(body.command,'stop');stopped=true;return send({state:'stopping'});}
 if(path==='/runs/run')return send({run:{id:'run',execution:${failure === "execution" ? "'legacy'" : "'openai_hosted'"},sessionId:${failure === "session" ? "null" : "'native-session'"},vanillaResult:{blockers:${failure === "blocker" ? "['Cannot access target']" : "[]"}},state:stopped?'stopped':${failure === "finished-blocker" ? "'blocked'" : failure === "finished-without-output" ? "'completed'" : "'running'"},completedAt:${["finished-blocker", "finished-without-output"].includes(failure) ? "'2026-11-26T12:00:00Z'" : "undefined"},blockers:${failure === "finished-blocker" ? "['Browser stayed at about:blank']" : "[]"},stopReason:stopped?'Stopped by user':undefined},cost:{workerAttempts:[{machineId:null}]},coverage:[],evidence:${["evidence", "finished-blocker", "finished-without-output"].includes(failure) ? "[]" : "[{id:'browser',kind:'agent_artifact'},{id:'screenshot',kind:'agent_artifact'}]"}});
 if(path==='/evidence/browser')return send({id:'browser',kind:'agent_artifact',action:{path:'/workspace/outputs/homepage.txt'},observation:{url:'https://lux-checked-gholtzaps-projects.vercel.app',body:${failure === "heading" ? "'https://luxagent.dev/ Access is blocked'" : "'https://luxagent.dev/ Find bugs in your web app.'"},controls:[]}});
 if(path==='/evidence/screenshot')return send({id:'screenshot',kind:'agent_artifact',action:{path:'/workspace/outputs/homepage.png'},observation:{screenshot:${failure === "screenshot" ? "null" : "{mediaType:'image/png',data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1xkAAAAASUVORK5CYII='}"}}});
 if(path==='/tests/test/cleanup'){${["finished-blocker", "finished-without-output"].includes(failure) ? "" : "assert(stopped);"}cleaned=true;return send({cleanupComplete:true,runs:[{worker:null,sessions:[{closed:true}],resources:[]}]});}
 if(path==='/runs/run/cost'){assert(cleaned);if(stableWaited)assert.equal(stableWaited,70000);return send({totalEstimatedMicros:25000,prepaid:process.env.LUX_RELEASE_PAYMENT_METHOD==='prepaid'?{reservedMicros:100000,chargedMicros:25000,settledAt:'2026-10-26T00:00:00Z'}:undefined,meteringUnknown:false});}
 if(path==='/agents'&&options.method==='GET')return send([]);
 if(options.method==='DELETE'){assert(cleaned);return send({deleted:true});}
 throw Error('Unexpected request '+path);
};process.on('exit',()=>{${["finished-blocker", "finished-without-output"].includes(failure) ? "" : "assert(stopped);"}assert(cleaned);${!fail ? "assert.equal(stableWaited,70000);" : ""}});
`,
      );
      try {
        const run = () =>
          promisify(execFile)(
            process.execPath,
            [
              "--import",
              hook,
              fileURLToPath(
                new URL("../scripts/release-acceptance.mjs", import.meta.url),
              ),
            ],
            {
              cwd: dir,
              env: {
                ...process.env,
                RELEASE_SHA: sha,
                LUX_RELEASE_API_TOKEN: "lux_test",
                LUX_RELEASE_ACCEPTANCE_ALLOWANCE_CENTS: "25",
                LUX_RELEASE_PAYMENT_METHOD: payment,
                FLY_APP: "lux-test",
                FLY_API_TOKEN: "fly_test",
              },
              timeout: 15000,
            },
          );
        if (fail) await assert.rejects(run());
        else
          await run().catch(async (error) => {
            console.error(
              await readFile(join(dir, "release-acceptance.json"), "utf8"),
            );
            throw error;
          });
        const receipt = JSON.parse(
          await readFile(join(dir, "release-acceptance.json"), "utf8"),
        );
        assert.equal(receipt.cleanupComplete, true);
        assert.equal(receipt.estimatedMicros, 25000);
        assert.equal(receipt.passed, !fail);
        if (["finished-blocker", "finished-without-output"].includes(failure)) {
          assert(receipt.runFailure);
          assert.equal(
            receipt.runFailure.state,
            failure === "finished-blocker" ? "blocked" : "completed",
          );
          assert.match(
            receipt.error,
            failure === "finished-blocker"
              ? /Browser stayed at about:blank/
              : /finished without/,
          );
        }
        if (!fail) {
          if (payment === "prepaid")
            assert.equal(receipt.returnedMicros, 75000);
          else {
            assert.equal(receipt.estimatedMicros, 25000);
            assert.equal(receipt.chargedMicros, undefined);
          }
          assert.equal(receipt.paymentMethod, payment);
          assert.equal(receipt.chargeStable, true);
          assert.equal(receipt.execution, "openai_hosted");
          assert.equal(receipt.sessionId, "native-session");
          assert.equal(receipt.screenshotEvidenceId, "screenshot");
          assert(
            (await readFile(join(dir, "native-acceptance.png")))
              .subarray(0, 8)
              .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
          );
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
});
