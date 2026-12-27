// Failure: a production hold still spends runner time on a new full suite;
// the operator's explicit held validation silently bypasses the hold for deploy.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

for (const validate of [false, true])
  test(`the real scheduled controller ${validate ? "admits explicitly requested validation during" : "skips new CI during"} a production hold`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "lux-batch-controller-"));
    const client = new URL("../scripts/queue-github.mjs", import.meta.url).href;
    const controller = new URL("../scripts/queue.mjs", import.meta.url)
      .pathname;
    await writeFile(join(dir, "event.json"), "{}");
    await writeFile(
      join(dir, "transport.mjs"),
      `
      import {GithubQueue} from ${JSON.stringify(client)};
      import {writeFileSync} from 'node:fs';
      const a='a'.repeat(40),b='b'.repeat(40);
      const state={version:1,entries:[],release:null,deployed:null},pulls=[];
      Object.assign(GithubQueue.prototype,{
        artifacts:async()=>[],
        load:async()=>state,save:async()=>writeFileSync('saved-state.json',JSON.stringify(state)),status:async()=>{},
        main:async()=>a,tree:async id=>id===a?'1'.repeat(40):'2'.repeat(40),ready:async()=>false,
        pull:async n=>({number:n,head:b,headRef:'lux-queue/batch/'+b,state:'open',draft:false,base:'main',repository:'luxagent-dev/lux',files:[]}),
        api:async(path,method='GET',body)=>{
          if(path==='/git/ref/heads/dev')return{object:{sha:b}};
          if(path.startsWith('/git/ref/heads/lux-queue/batch/'))return null;
          if(path==='/git/refs'||path.endsWith('/labels'))return{};
          if(path==='/pulls'&&method==='POST'){const pr={number:10,head:{ref:body.head,sha:b},base:{ref:'main'},labels:[],draft:false};pulls.push(pr);return pr;}
          if(path.startsWith('/pulls?'))return pulls;
          throw Error('Unexpected '+method+' '+path);
        },
        dispatchRelease:async()=>{throw Error('A held release was dispatched');}
      });
    `,
    );
    try {
      await promisify(execFile)(
        process.execPath,
        ["--import", join(dir, "transport.mjs"), controller, "schedule"],
        {
          cwd: dir,
          env: {
            ...process.env,
            GITHUB_ACTIONS: "true",
            GITHUB_REPOSITORY: "luxagent-dev/lux",
            GITHUB_REF: "refs/heads/main",
            GITHUB_EVENT_PATH: join(dir, "event.json"),
            LUX_BATCH_RELEASE_ENABLED: "true",
            QUEUE_PRODUCTION_HOLD: "true",
            QUEUE_RELEASE_ENABLED: "true",
            QUEUE_ACCEPTANCE_ALLOWANCE_CENTS: "100",
            BATCH_VALIDATE_WHILE_HELD: String(validate),
          },
          timeout: 10000,
        },
      );
      const selected = JSON.parse(
        await readFile(join(dir, "batch-selection.json"), "utf8"),
      );
      assert.equal(selected.state, validate ? "submitted" : "held");
      const receipt = JSON.parse(
        await readFile(join(dir, "queue-receipt.json"), "utf8"),
      );
      assert.equal(receipt.entries.length, validate ? 1 : 0);
      if (validate) assert.equal(receipt.entries[0].devSha, "b".repeat(40));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

test("the scheduled controller reconciles finished CI and skips ineligible pulls", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lux-schedule-reconcile-"));
  const client = new URL("../scripts/queue-github.mjs", import.meta.url).href;
  const controller = new URL("../scripts/queue.mjs", import.meta.url).pathname;
  await writeFile(join(dir, "event.json"), "{}");
  await writeFile(
    join(dir, "transport.mjs"),
    `
import{GithubQueue}from ${JSON.stringify(client)};
const a='a'.repeat(40),b='b'.repeat(40),c='c'.repeat(40),d='d'.repeat(40);
const state={version:1,release:null,deployed:null,entries:[{number:10,head:b,devSha:b,phase:'testing',base:a,candidate:{sha:b,tree:'2'.repeat(40)}}]};
const listed=(number,sha,repo='luxagent-dev/lux')=>({number,state:'open',head:{ref:'lux-queue/batch/'+sha,sha,repo:{full_name:repo}},base:{ref:'main'},labels:[{name:'queue:ready'}],draft:false});
const pulls=[listed(9,b,'other/lux'),listed(10,b)];
Object.assign(GithubQueue.prototype,{
artifacts:async()=>[],
load:async()=>state,save:async()=>{},status:async()=>{},main:async()=>a,tree:async sha=>sha===a?'1'.repeat(40):sha===b?'2'.repeat(40):'3'.repeat(40),
pull:async n=>{
  if(n===9)throw Error('The fork must be skipped before loading its details');
  const head=n===10?b:n===12?d:c;
  return {number:n,head,headRef:'lux-queue/batch/'+head,state:'open',draft:n===12,base:'main',repository:'luxagent-dev/lux',files:[]};
},
integration:async()=>({status:'completed',conclusion:'failure',runId:123}),ready:async()=>true,
candidate:async()=>({sha:d,tree:'3'.repeat(40),base:a,head:c,branch:'candidate'}),dispatch:async()=>{},
api:async(path,method='GET',body)=>{
if(path==='/git/ref/heads/dev')return{object:{sha:c}};
if(path.startsWith('/git/ref/heads/lux-queue/batch/'))return null;
if(path==='/git/refs'||path.endsWith('/labels'))return{};
if(path==='/pulls'&&method==='POST'){const p=listed(11,c);pulls.push(listed(12,d),p);return p;}
if(path.startsWith('/pulls?'))return pulls;
throw Error('Unexpected '+method+' '+path);
},dispatchRelease:async()=>{throw Error('No validated release exists');}
});
`,
  );
  try {
    const requestedAt = "2026-12-01T21:00:00.000Z";
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ["--import", join(dir, "transport.mjs"), controller, "schedule"],
      {
        cwd: dir,
        env: {
          ...process.env,
          GITHUB_ACTIONS: "true",
          GITHUB_REPOSITORY: "luxagent-dev/lux",
          GITHUB_REF: "refs/heads/main",
          GITHUB_EVENT_NAME: "workflow_dispatch",
          GITHUB_EVENT_PATH: join(dir, "event.json"),
          LUX_BATCH_RELEASE_ENABLED: "true",
          QUEUE_PRODUCTION_HOLD: "false",
          QUEUE_RELEASE_ENABLED: "true",
          QUEUE_LIVE_ACCEPTANCE_ENABLED: "false",
          QUEUE_ACCEPTANCE_ALLOWANCE_CENTS: "100",
          RELEASE_REQUESTED_AT: requestedAt,
        },
        timeout: 10000,
      },
    );
    const selection = JSON.parse(
      await readFile(join(dir, "batch-selection.json"), "utf8"),
    );
    assert.equal(selection.state, "submitted");
    assert.match(stdout, /Skipping pull request #12/);
    const state = JSON.parse(
      await readFile(join(dir, "queue-receipt.json"), "utf8"),
    );
    assert.equal(state.entries[0].phase, "failed");
    assert.equal(state.entries[1].phase, "testing");
    assert.equal(state.entries[1].requestedAt, requestedAt);
    assert.deepEqual(
      state.entries.map((entry: { number: number }) => entry.number),
      [10, 11],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
