// Failures: a blocked production lease prevents checking its own repair;
// validation displaces that lease, starts paid work, repeats CI, or escapes a hold.
import test from "node:test";
import { ciStore } from "./ci-store-fixture.ts";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

for (const mode of [
  "blocked",
  "pending",
  "active",
  "same-source",
  "unheld",
  "ordinary",
  "scheduled-held",
  "scheduled-owned",
])
  test(`real held validation handles ${mode} production without admitting paid work`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "lux-held-recovery-"));
    const scheduled = mode.startsWith("scheduled-");
    const allowed = ["blocked", "pending"].includes(mode) || scheduled;
    await writeFile(join(dir, "event.json"), "{}");
    await writeFile(
      join(dir, "transport.mjs"),
      `
      import {GithubQueue} from ${JSON.stringify(new URL("../scripts/queue-github.mjs", import.meta.url).href)};
      import {existsSync,readFileSync,writeFileSync} from 'node:fs';
      const a='a'.repeat(40),b='b'.repeat(40),c='c'.repeat(40),d='d'.repeat(40),e='e'.repeat(40);
      const old={number:1,head:d,devSha:${mode === "same-source" ? "b" : "d"},phase:${JSON.stringify(mode === "pending" ? "merged" : "releasing")},candidate:{sha:d,tree:${JSON.stringify((mode === "same-source" ? "2" : "3").repeat(40))}}};
      const initial={version:1,entries:[old],release:${mode === "pending" ? "null" : "{owner:'123',sha:d,mainSha:a,tree:'3'.repeat(40),phase:'blocked'}"},deployed:null};
      ${mode === "active" ? "initial.entries.push({number:2,head:e,devSha:e,phase:'testing',base:a,candidate:{sha:e,tree:'2'.repeat(40)}});" : ""}
      const state=existsSync('saved.json')?JSON.parse(readFileSync('saved.json','utf8')):initial;
      const dispatched=existsSync('dispatched.json')?JSON.parse(readFileSync('dispatched.json','utf8')):[];
      const pulls=[];
      Object.assign(GithubQueue.prototype,{
        load:async()=>state, save:async()=>writeFileSync('saved.json',JSON.stringify(state)),status:async()=>{},releaseAlert:async()=>{},
        main:async()=>a,tree:async id=>(id===a?'1':id===d?'3':'2').repeat(40),ready:async()=>true,
        pull:async n=>({number:n,head:n===2?e:b,headRef:'lux-queue/batch/'+(n===2?e:b),state:'open',draft:false,base:'main',repository:'luxagent-dev/lux',files:[]}),
        candidate:async(n,base,head)=>({sha:c,tree:'2'.repeat(40),base,head}),
        dispatch:async entry=>{dispatched.push(entry.candidate);writeFileSync('dispatched.json',JSON.stringify(dispatched));},
        integration:async()=>null,
        artifacts:async()=>[],
        dispatchRelease:async()=>{throw Error('Validation admitted paid production');},
        api:async(path,method='GET',body)=>{
          if(path==='/actions/runs/123')return{status:'completed',event:'workflow_dispatch',path:'.github/workflows/queue-release.yml',head_branch:'main',head_repository:{full_name:'luxagent-dev/lux'},run_attempt:1};
          if(path.includes('/attempts/1/jobs?'))return{jobs:[{name:'deploy',conclusion:'failure'}]};
          if(path==='/git/ref/heads/dev')return{object:{sha:b}};
          if(path.startsWith('/git/ref/heads/lux-queue/batch/'))return null;
          if(path==='/git/refs'||path.endsWith('/labels'))return{};
          if(path==='/pulls'&&method==='POST'){const pr={number:10,head:{ref:body.head,sha:b},base:{ref:'main'},labels:[],draft:false};pulls.push(pr);return pr;}
          if(path.startsWith('/pulls?'))return pulls;
          throw Error('Unexpected '+method+' '+path);
        }
      });
    `,
    );
    const execute = () =>
      promisify(execFile)(
        process.execPath,
        [
          "--import",
          join(dir, "transport.mjs"),
          new URL("../scripts/queue.mjs", import.meta.url).pathname,
          "schedule",
        ],
        {
          cwd: dir,
          timeout: 10000,
          env: {
            ...process.env,
            GITHUB_ACTIONS: "true",
            GITHUB_REPOSITORY: "luxagent-dev/lux",
            GITHUB_REF: "refs/heads/main",
            GITHUB_EVENT_NAME: scheduled ? "schedule" : "workflow_dispatch",
            GITHUB_EVENT_PATH: join(dir, "event.json"),
            LUX_BATCH_RELEASE_ENABLED: "true",
            QUEUE_PRODUCTION_HOLD: String(
              !["unheld", "scheduled-owned"].includes(mode),
            ),
            QUEUE_RELEASE_ENABLED: "true",
            QUEUE_ACCEPTANCE_ALLOWANCE_CENTS: "100",
            BATCH_VALIDATE_WHILE_HELD: String(
              mode !== "ordinary" && !scheduled,
            ),
          },
        },
      );
    try {
      await execute();
      const selected = JSON.parse(
        await readFile(join(dir, "batch-selection.json"), "utf8"),
      );
      assert.equal(
        selected.state,
        allowed ? "submitted" : mode === "ordinary" ? "held" : "waiting",
      );
      if (allowed) {
        const dispatched = JSON.parse(
          await readFile(join(dir, "dispatched.json"), "utf8"),
        );
        assert.equal(dispatched.length, 1);
        assert.equal(dispatched[0].head, "b".repeat(40));
        await execute();
        assert.equal(
          JSON.parse(await readFile(join(dir, "dispatched.json"), "utf8"))
            .length,
          1,
        );
      } else
        await assert.rejects(readFile(join(dir, "dispatched.json")), {
          code: "ENOENT",
        });
      const saved = JSON.parse(await readFile(join(dir, "saved.json"), "utf8"));
      assert.equal(
        saved.release?.owner ?? null,
        mode === "pending" ? null : "123",
      );
      if (saved.release) {
        assert.equal(saved.release.sha, "d".repeat(40));
        assert.equal(saved.release.cleanupComplete, false);
      }
      await mkdir("test-results/queue", { recursive: true });
      await writeFile(
        `test-results/queue/held-recovery-${mode}.json`,
        JSON.stringify(
          {
            command: "node --test test/batch-held-recovery.test.ts",
            mode,
            selected,
            releaseOwner: saved.release?.owner ?? null,
            integrationDispatches: allowed ? 1 : 0,
            paidReleaseDispatches: 0,
            passed: true,
          },
          null,
          2,
        ) + "\n",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

test("real batch selection shares one reservation for the newest checked pending snapshot", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lux-batch-release-selection-"));
  const entries = [1, 2, 3].map((number) => ({
    number,
    head: String(number).repeat(40),
    ...(number < 3 ? { devSha: String(number).repeat(40) } : {}),
    phase: "merged",
    separateRelease: true,
    mainSha: String(number + 3).repeat(40),
    integrationRunId: number,
    candidate: {
      sha: String(number).repeat(40),
      tree: String(number).repeat(40),
    },
  }));
  await writeFile(join(dir, "event.json"), "{}");
  await writeFile(
    join(dir, "transport.mjs"),
    `
    import {GithubQueue} from ${JSON.stringify(new URL("../scripts/queue-github.mjs", import.meta.url).href)};
    import {existsSync,readFileSync,writeFileSync} from 'node:fs';
    const state=existsSync('saved.json')?JSON.parse(readFileSync('saved.json','utf8')):${JSON.stringify({ version: 1, entries, release: null, deployed: null })};
    Object.assign(GithubQueue.prototype,{
      load:async()=>state,save:async()=>writeFileSync('saved.json',JSON.stringify(state)),
      api:async()=>{throw Error('Selection attempted a network operation');}
    });
  `,
  );
  const store = await ciStore(dir);
  const execute = () =>
    promisify(execFile)(
      process.execPath,
      [
        "--import",
        join(dir, "transport.mjs"),
        new URL("../scripts/queue.mjs", import.meta.url).pathname,
        "select-release",
      ],
      {
        cwd: dir,
        timeout: 10000,
        env: {
          ...process.env,
          GITHUB_ACTIONS: "true",
          GITHUB_REPOSITORY: "luxagent-dev/lux",
          GITHUB_REF: "refs/heads/main",
          GITHUB_EVENT_PATH: join(dir, "event.json"),
          GITHUB_RUN_ID: "12345",
          LUX_CI_STORE: store,
          GITHUB_RUN_ATTEMPT: "1",
          LUX_BATCH_RELEASE_ENABLED: "true",
          QUEUE_PRODUCTION_HOLD: "false",
          QUEUE_ACCEPTANCE_ALLOWANCE_CENTS: "100",
          QUEUE_COMBINE_PENDING_RELEASES: "false",
        },
      },
    );
  try {
    await execute();
    const selected = JSON.parse(
      await readFile(join(dir, "release-selection.json"), "utf8"),
    );
    assert.deepEqual(selected.prs, [1, 2]);
    assert.equal(selected.sha, "2".repeat(40));
    assert.equal(selected.integrationRunId, 2);
    assert.equal(selected.acceptanceReservedMicros, 250000);
    await execute();
    assert.deepEqual(
      JSON.parse(await readFile(join(dir, "release-selection.json"), "utf8")),
      selected,
    );
    const saved = JSON.parse(await readFile(join(dir, "saved.json"), "utf8"));
    assert.deepEqual(
      saved.entries.map((e: any) => e.phase),
      ["releasing", "releasing", "merged"],
    );
    await mkdir("test-results/queue", { recursive: true });
    await writeFile(
      "test-results/queue/coalesced-batch-release.json",
      JSON.stringify(
        {
          command: "node --test test/batch-held-recovery.test.ts",
          selection: selected,
          passed: true,
        },
        null,
        2,
      ) + "\n",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
