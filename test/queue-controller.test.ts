// Failure case: a full waiting queue blocks its own controller before it can
// remove stale heads or finish the checks already admitted.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

test("the real controller drains admitted work when its waiting queue is full", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lux-queue-capacity-"));
  const client = new URL("../scripts/queue-github.mjs", import.meta.url).href;
  const controller = new URL("../scripts/queue.mjs", import.meta.url).pathname;
  await writeFile(join(dir, "event.json"), "{}");
  await writeFile(
    join(dir, "transport.mjs"),
    `
    import {GithubQueue} from ${JSON.stringify(client)};
    const state={version:1,entries:Array.from({length:50},(_,i)=>({number:i+1,head:'old'+i,phase:'queued'})),release:null,deployed:null};
    Object.assign(GithubQueue.prototype,{
      load:async()=>state,save:async()=>{},status:async()=>{},
      api:async()=>[{number:51,head:{sha:'new'},labels:[{name:'queue:ready'}]}],
      pull:async(number)=>({number,head:'new',state:number===51?'open':'closed',draft:false,base:'main',repository:'luxagent-dev/lux',files:[]})
    });
  `,
  );
  try {
    await promisify(execFile)(
      process.execPath,
      ["--import", join(dir, "transport.mjs"), controller, "controller"],
      {
        cwd: dir,
        env: {
          ...process.env,
          GITHUB_ACTIONS: "true",
          GITHUB_EVENT_NAME: "workflow_dispatch",
          GITHUB_REPOSITORY: "luxagent-dev/lux",
          GITHUB_REF: "refs/heads/main",
          GITHUB_EVENT_PATH: join(dir, "event.json"),
        },
        timeout: 10000,
      },
    );
    const state = JSON.parse(
      await readFile(join(dir, "queue-receipt.json"), "utf8"),
    );
    assert.equal(state.entries.length, 50);
    assert.equal(
      state.entries.filter((e: { phase: string }) => e.phase === "failed")
        .length,
      3,
    );
    await mkdir("test-results/queue", { recursive: true });
    await writeFile(
      "test-results/queue/capacity.json",
      JSON.stringify(state, null, 2) + "\n",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
