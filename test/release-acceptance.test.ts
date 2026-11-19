import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

test("production acceptance stops one bounded run, returns credits, and cleans up on failure", async () => {
  for (const payment of ["prepaid", "customer_key"])
    for (const failure of [
      "none",
      "default-model",
      "default-access",
      "test-model",
      "preflight-model",
      "coverage",
      "worker-digest",
      "worker-source",
      "worker-owner",
    ]) {
      const fail = failure !== "none";
      const dir = await mkdtemp(join(tmpdir(), "lux-acceptance-"));
      const sha = "a".repeat(40),
        hook = join(dir, "transport.mjs");
      await writeFile(
        join(dir, "release-receipt.json"),
        JSON.stringify({
          sha,
          canonicalVerified: true,
          image: "registry.fly.io/lux-test@sha256:" + "b".repeat(64),
        }),
      );
      await writeFile(
        hook,
        `
import assert from 'node:assert/strict';import{createRequire,syncBuiltinESMExports}from'node:module';
import{agentSchema,MODEL}from${JSON.stringify(new URL("../src/domain.ts", import.meta.url).href)};
const require=createRequire(import.meta.url);require('node:timers/promises').setTimeout=async(ms)=>{if(!started)drainWaited+=ms};syncBuiltinESMExports();
let started=false,stopped=false,cleaned=false,balanceReads=0,drainWaited=0,acceptanceModel=MODEL,defaultChecked=false,agent;
globalThis.fetch=async(input,options={})=>{
 const url=new URL(input),path=url.pathname.replace('/api/v1',''),body=options.body&&JSON.parse(options.body);
 const send=value=>Response.json(value);
 if(url.origin==='https://api.machines.dev'){
   assert.equal(options.headers.authorization,'Bearer fly_test');
   return send({config:{metadata:{lux_run:${failure === "worker-owner" ? "'another-run'" : "'run'"}}},image_ref:{digest:'sha256:'+${failure === "worker-digest" ? "'c'" : "'b'"}.repeat(64),labels:{'org.opencontainers.image.revision':${failure === "worker-source" ? "'b'" : "'a'"}.repeat(40)}}});
 }
 if(path==='/account/openai-key'){assert.equal(process.env.LUX_RELEASE_PAYMENT_METHOD,'customer_key');return send({configured:true,validated:true,managed:false});}
 if(path==='/account/billing'){assert.equal(process.env.LUX_RELEASE_PAYMENT_METHOD,'prepaid');return send({availableUsdMicros:balanceReads++?975000:1000000});}
 if(path==='/tests'&&options.method==='POST')return send({id:'test',project:{id:'project'}});
 if(path==='/agents'&&options.method==='POST'){assert.equal(body.maxCostCents,10);assert.equal(body.maxMinutes,10);assert.equal(body.intervalMinutes,0);assert.equal(body.model,undefined,'Check the product default before selecting a cheaper test model');agent={...agentSchema.parse(body),id:'agent',createdAt:'2026-11-18T00:00:00Z'};assert.equal(agent.model,undefined);return send(agent);}
 if(path==='/agents/agent'&&options.method==='PUT'){assert(!started);assert(defaultChecked,'Check default model access without starting a paid session');const updated=agentSchema.parse(body);assert.equal(updated.model,'gpt-6-luna');for(const field of ['projectId','mode','maxCostCents','maxMinutes','maxActions','intervalMinutes','requireCleanup'])assert.equal(updated[field],agent[field]);assert.deepEqual(updated.rules,agent.rules);assert.deepEqual(updated.notificationEvents,[]);agent={...updated,id:'agent'};acceptanceModel=agent.model;return send({...agent,model:${failure === "test-model" ? "MODEL" : "acceptanceModel"}});}
 if(path==='/agents/agent/preflight'){assert.equal(body.paymentMethod,process.env.LUX_RELEASE_PAYMENT_METHOD);const model=agent.model||MODEL;if(!agent.model){defaultChecked=true;return send({model:${failure === "default-model" ? "'unexpected-model'" : "model"},ready:${failure === "default-access" ? "false" : "true"}});}assert.equal(model,'gpt-6-luna');return send({ready:true,model:${failure === "preflight-model" ? "MODEL" : "model"}});}
 if(path==='/agents/agent/runs'){assert(drainWaited>=60000,'Drain previous cron work before admission');assert(!started);assert.equal(acceptanceModel,'gpt-6-luna');started=true;return send({id:'run',model:acceptanceModel});}
 if(path==='/runs/run/control'){assert.equal(body.command,'stop');stopped=true;return send({state:'stopping'});}
 if(path==='/runs/run')return send({run:{id:'run',state:stopped?'stopped':'running',stopReason:stopped?'Stopped by user':undefined},cost:{workerAttempts:[{machineId:'machine'}]},coverage:[{status:${failure === "coverage" ? "'failed'" : "'passed'"},evidenceIds:['browser']}],evidence:[{id:'browser',kind:'browser'}]});
 if(path==='/evidence/browser')return send({kind:'browser',observation:{url:'https://luxagent.dev/',body:'Find bugs',controls:[]}});
 if(path==='/tests/test/cleanup'){assert(!started||stopped);cleaned=true;return send({cleanupComplete:true,runs:[{worker:{state:'retired'},sessions:[{closed:true}],resources:[]}]});}
 if(path==='/runs/run/cost'){assert(cleaned);return send({totalEstimatedMicros:25000,prepaid:process.env.LUX_RELEASE_PAYMENT_METHOD==='prepaid'?{reservedMicros:100000,chargedMicros:25000,settledAt:'2026-10-26T00:00:00Z'}:undefined,meteringUnknown:false});}
 if(path==='/agents'&&options.method==='GET')return send([]);
 if(options.method==='DELETE'){assert(cleaned);return send({deleted:true});}
 throw Error('Unexpected request '+path);
};process.on('exit',()=>{assert(!started||stopped);assert(cleaned);${["default-model", "default-access", "test-model", "preflight-model"].includes(failure) ? "assert(!started)" : ""}});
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
                LUX_RELEASE_PAYMENT_METHOD: payment,
                FLY_APP: "lux-test",
                FLY_API_TOKEN: "fly_test",
              },
              timeout: 15000,
            },
          );
        if (fail) await assert.rejects(run());
        else await run();
        const receipt = JSON.parse(
          await readFile(join(dir, "release-acceptance.json"), "utf8"),
        );
        assert.equal(receipt.cleanupComplete, true);
        assert.equal(receipt.passed, !fail);
        if (
          [
            "default-model",
            "default-access",
            "test-model",
            "preflight-model",
          ].includes(failure)
        )
          assert.equal(receipt.runId, undefined);
        if (!fail) {
          if (payment === "prepaid")
            assert.equal(receipt.returnedMicros, 75000);
          else {
            assert.equal(receipt.estimatedMicros, 25000);
            assert.equal(receipt.chargedMicros, undefined);
          }
          assert.equal(receipt.defaultModel, "gpt-6.2-sol");
          assert.equal(receipt.defaultModelAccessVerified, true);
          assert.equal(receipt.acceptanceModel, "gpt-6-luna");
          assert.equal(receipt.paymentMethod, payment);
          assert.equal(receipt.chargeStable, true);
          assert.equal(receipt.workerImage.sourceSha, sha);
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
});
