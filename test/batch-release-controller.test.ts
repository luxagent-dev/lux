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
        load:async()=>state,save:async()=>writeFileSync('saved-state.json',JSON.stringify(state)),status:async()=>{},
        main:async()=>a,tree:async id=>id===a?'1'.repeat(40):'2'.repeat(40),ready:async()=>false,
        pull:async n=>({number:n,head:b,headRef:'lux-queue/batch/'+b,state:'open',draft:false,base:'main',repository:'gholtzap/lux',files:[]}),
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
            GITHUB_REPOSITORY: "gholtzap/lux",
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
