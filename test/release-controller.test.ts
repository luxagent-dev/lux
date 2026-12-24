// Exercise the actual protected controller entry point. External transport is
// synthetic; any unmocked network access fails before making a request.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm, mkdir } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("the protected controller reconciles success, blocks unknown cleanup, and respects a production hold", async () => {
  const results = [];
  for (const scenario of ["success", "missing", "held"]) {
    const dir = await mkdtemp(join(tmpdir(), "lux-release-controller-"));
    try {
      const release = {
        owner: "123",
        sha: "a".repeat(40),
        mainSha: "b".repeat(40),
        tree: "c".repeat(40),
        integrationRunId: 10,
        prs: [1],
        heads: ["head"],
        selectedAt: "2026-10-27T00:00:00Z",
      };
      const state = {
        version: 1,
        release: scenario === "held" ? null : release,
        deployed: null,
        entries: [
          {
            number: 1,
            head: "head",
            phase: scenario === "held" ? "merged" : "releasing",
            queuedAt: "now",
            separateRelease: false,
            integrationRunId: 10,
            candidate: {
              sha: release.sha,
              tree: release.tree,
              base: "base",
              head: "head",
            },
          },
        ],
      };
      await writeFile(join(dir, "state.json"), JSON.stringify(state));
      await writeFile(join(dir, "event.json"), "{}");
      await writeFile(
        join(dir, "transport.mjs"),
        `
    import assert from 'node:assert/strict';import {readFile,writeFile} from 'node:fs/promises';
    import {GithubQueue} from ${JSON.stringify(new URL("../scripts/queue-github.mjs", import.meta.url).href)};
    globalThis.fetch=()=>{throw Error('Unmocked network request');};
    const state=JSON.parse(await readFile('state.json','utf8'));
    Object.assign(GithubQueue.prototype,{
     load:async()=>state,save:async()=>writeFile('state.json',JSON.stringify(state)),status:async()=>{},
     releaseAlert:async()=>writeFile('alert','cleanup evidence missing'),
     dispatchRelease:async()=>{throw Error('Unexpected release dispatch under hold');},
     artifacts:async()=>${JSON.stringify(scenario === "success" ? [{ name: "queue-production-123-1", runId: 123, createdAt: "2026-10-27T00:00:00Z", expired: false }] : [])},
     api:async(path)=>{
      if(path.startsWith('/pulls?'))return [];
      assert.equal(path,'/actions/runs/123');return {status:'completed',run_attempt:2,event:'workflow_dispatch',path:'.github/workflows/queue-release.yml',head_branch:'main',head_repository:{full_name:'luxagent-dev/lux'}};
     },
     downloadRelease:async()=>({receipt:{...state.release,queueOwner:'123',checkRunId:10,promoted:true,canonicalVerified:true},acceptance:{sha:state.release.sha,runId:'original-paid-run',passed:true,cleanupComplete:true,recordsRemoved:true,chargeStable:true}})
    });`,
      );
      await promisify(execFile)(
        process.execPath,
        [
          "--import",
          join(dir, "transport.mjs"),
          new URL("../scripts/queue.mjs", import.meta.url).pathname,
          "controller",
        ],
        {
          cwd: dir,
          env: {
            ...process.env,
            GITHUB_ACTIONS: "true",
            GITHUB_EVENT_NAME: "workflow_dispatch",
            GITHUB_REPOSITORY: "luxagent-dev/lux",
            GITHUB_REF: "refs/heads/main",
            GITHUB_EVENT_PATH: join(dir, "event.json"),
            QUEUE_RELEASE_ENABLED: "true",
            QUEUE_PRODUCTION_HOLD: "true",
          },
          timeout: 10000,
        },
      );
      const result = JSON.parse(
        await readFile(join(dir, "queue-receipt.json"), "utf8"),
      );
      if (scenario === "success") {
        assert.equal(result.release, null);
        assert.equal(result.deployed.acceptance.runId, "original-paid-run");
      }
      if (scenario === "missing") {
        assert.equal(result.release.phase, "blocked");
        assert.equal(result.release.cleanupComplete, false);
        assert(await readFile(join(dir, "alert"), "utf8"));
      }
      if (scenario === "held") {
        assert.equal(result.release, null);
        assert.equal(result.entries[0].phase, "merged");
      }
      results.push({ scenario, state: result, paidCalls: 0 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  await mkdir("test-results/release-lifecycle", { recursive: true });
  await writeFile(
    "test-results/release-lifecycle/controller.json",
    JSON.stringify(
      { command: "node --test test/release-controller.test.ts", results },
      null,
      2,
    ),
  );
});
