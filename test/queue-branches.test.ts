// Run the real merge controller against a synthetic GitHub. Any request that
// this test doesn't expect fails.
//
// Ways the branch sweep could fail:
// - it closes a failed release's open pull request, so the retry is impossible;
// - it deletes a branch that a running or waiting attempt still needs;
// - it deletes the newest failure before a later release has shipped its fix;
// - it treats a release that failed again after a later success as old;
// - it leaves behind the earlier candidate of a retried attempt;
// - it deletes a branch it doesn't recognize or that the queue never recorded;
// - it reads only the first page of open pull requests;
// - it asks for more pages of branches: GitHub ignores the page number there and
//   returns every branch each time, so a paging loop would never end;
// - it deletes anything while deletion is turned off, or before a release passes;
// - one rejected deletion fails a finished release or stops the other deletions;
// - a permission problem repeats the same failing request for every branch.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm, mkdir } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sha = (digit: string) => digit.repeat(40);
const batch = (digit: string) => `lux-queue/batch/${sha(digit)}`;
const candidate = (number: number, digit: string, base = "0") =>
  `lux-queue/candidate/${number}-${digit.repeat(12)}-${base.repeat(12)}`;

function entry(number: number, digit: string, phase: string, extra = {}) {
  return {
    number,
    head: sha(digit),
    devSha: sha(digit),
    phase,
    queuedAt: "2026-12-01T00:00:00.000Z",
    separateRelease: false,
    integrationRunId: number,
    candidate: {
      sha: sha("c"),
      tree: sha("d"),
      base: sha("0"),
      head: sha(digit),
      branch: candidate(number, digit),
    },
    ...extra,
  };
}

const release = {
  owner: "123",
  sha: sha("c"),
  mainSha: sha("b"),
  tree: sha("d"),
  integrationRunId: 60,
  prs: [60],
  heads: [sha("6")],
  devSha: sha("6"),
  selectedAt: "2026-12-10T00:00:00.000Z",
  liveAcceptance: false,
};
const receipt = {
  ...release,
  queueOwner: release.owner,
  checkRunId: release.integrationRunId,
  promoted: true,
  canonicalVerified: true,
  execution: "openai_hosted",
  canonicalURL: "https://luxagent.dev",
  canonicalStatus: 200,
  canonicalProjectId: "project",
  deploymentId: "deployment",
  canonicalDeploymentId: "deployment",
  discord: {
    commit: release.sha,
    transport: "http",
    deploymentId: "deployment",
    url: "https://luxagent.dev/api/integrations/discord/interactions",
    status: 401,
    unsignedRejected: true,
    configured: true,
    applicationId: "123456789012345678",
  },
};
const failedAgain = {
  owner: "99",
  passed: false,
  cleanupComplete: true,
  abandonedAt: "2026-12-11T00:00:00.000Z",
};
const failedBefore = {
  ...failedAgain,
  owner: "98",
  abandonedAt: "2026-12-09T00:00:00.000Z",
};
const entries = () => [
  entry(10, "1", "failed"),
  entry(20, "2", "failed"),
  entry(30, "3", "release-failed", { release: failedBefore }),
  entry(40, "4", "release-failed", { release: failedAgain }),
  entry(50, "5", "merged", { devSha: undefined }),
  entry(60, "6", "releasing"),
  entry(70, "7", "failed"),
];

// Pull request 20 is still open, so its failed release can be retried.
const openPull = {
  number: 20,
  head: { ref: batch("2"), sha: sha("2") },
  base: { ref: "main" },
  labels: [],
};
const removable = [
  batch("1"),
  candidate(10, "1"),
  candidate(10, "1", "9"),
  batch("3"),
  candidate(30, "3"),
  batch("6"),
  candidate(60, "6"),
];
const needed = [
  batch("2"),
  candidate(20, "2"),
  batch("4"),
  candidate(40, "4"),
  candidate(50, "5"),
  batch("7"),
  candidate(70, "7"),
  batch("8"),
  candidate(80, "8"),
  "lux-queue/candidate/10-short",
  "lux-queue/something-else",
];

async function control({
  enabled = "",
  rejected = [] as string[],
  verified = true,
  padding = 0,
}) {
  const dir = await mkdtemp(join(tmpdir(), "lux-queue-branches-"));
  try {
    const branches = [
      ...Array.from({ length: padding }, (_, i) => `lux-queue/other/${i}`),
      ...needed,
      ...removable,
    ];
    const pulls = [
      ...Array.from({ length: padding }, (_, i) => ({
        ...openPull,
        number: 1000 + i,
        head: { ref: `feat/${i}`, sha: sha("e") },
      })),
      openPull,
    ];
    await writeFile(join(dir, "event.json"), "{}");
    await writeFile(
      join(dir, "transport.mjs"),
      `
      import {appendFileSync,readFileSync} from 'node:fs';
      import {GithubQueue} from ${JSON.stringify(new URL("../scripts/queue-github.mjs", import.meta.url).href)};
      globalThis.fetch=()=>{throw Error('Unmocked network request');};
      const release=${JSON.stringify(release)};
      const state={version:1,release,deployed:null,entries:${JSON.stringify(entries())}};
      const branches=${JSON.stringify(branches)},pulls=${JSON.stringify(pulls)},rejected=${JSON.stringify(rejected)};
      const page=(items,path)=>{const q=new URL(path,'https://x').searchParams,size=Number(q.get('per_page')||30),n=Number(q.get('page')||1);return items.slice((n-1)*size,n*size);};
      Object.assign(GithubQueue.prototype,{
        load:async()=>state,save:async()=>{},status:async()=>{},releaseAlert:async()=>{},cleanupRelease:async()=>{},
        dispatchRelease:async()=>{},
        artifacts:async()=>${verified ? "[{name:'queue-production-123-1',runId:123,createdAt:'2026-12-10T00:00:00Z',expired:false}]" : "[]"},
        downloadRelease:async()=>({receipt:${JSON.stringify(receipt)}}),
        api:async(path,method='GET')=>{
          if(method==='DELETE'){
            appendFileSync('requests.txt',path+'\\n');
            if(rejected.some(name=>path.endsWith('/'+name)))throw Error('GitHub DELETE failed (403).');
            return null;
          }
          if(path.startsWith('/pulls?state=open'))return page(pulls,path);
          if(path.startsWith('/git/matching-refs/heads/lux-queue/')){appendFileSync('listed.txt','x');if(readFileSync('listed.txt','utf8').length>1)throw Error('Listed the branches twice.');return branches.map(name=>({ref:'refs/heads/'+name,object:{sha:'f'.repeat(40)}}));}
          if(path==='/actions/runs/123')return {status:'completed',run_attempt:2,event:'workflow_dispatch',path:'.github/workflows/queue-release.yml',head_branch:'main',head_repository:{full_name:'luxagent-dev/lux'}};
          throw Error('Unexpected request '+method+' '+path);
        }
      });`,
    );
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        "--import",
        join(dir, "transport.mjs"),
        new URL("../scripts/queue.mjs", import.meta.url).pathname,
        "reconcile-release",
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
          LUX_BATCH_RELEASE_ENABLED: "true",
          QUEUE_BRANCH_SWEEP_ENABLED: enabled,
        },
        timeout: 20000,
      },
    ).catch((error) => {
      // A release whose result is unknown exits with 1 by design.
      if (verified) throw error;
      return error as { stdout: string };
    });
    const state = JSON.parse(
      await readFile(join(dir, "queue-receipt.json"), "utf8"),
    );
    const requests = await readFile(join(dir, "requests.txt"), "utf8").catch(
      () => "",
    );
    const line = stdout
      .split("\n")
      .find((text) => text.startsWith('{"branchSweep"'));
    return {
      state,
      requests: requests
        .split("\n")
        .filter(Boolean)
        .map((path) => path.replace("/git/refs/heads/", "")),
      report: line ? JSON.parse(line).branchSweep : null,
      stdout,
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("a verified release clears old queue branches and keeps the ones still needed", async () => {
  const results: Record<string, unknown> = {};

  const off = await control({});
  assert.deepEqual(off.requests, []);
  assert.equal(off.report.enabled, false);
  assert.deepEqual(
    off.report.remove.map((item: { branch: string }) => item.branch).sort(),
    [...removable].sort(),
  );
  assert.equal(off.state.entries[5].phase, "verified");
  results.off = off.report;

  const on = await control({ enabled: "true" });
  assert.deepEqual([...on.requests].sort(), [...removable].sort());
  assert.deepEqual(
    on.report.deleted.map((item: { branch: string }) => item.branch).sort(),
    [...removable].sort(),
  );
  // The log must hold enough to restore a branch.
  assert(
    on.report.deleted.every((item: { sha: string }) => item.sha === sha("f")),
  );
  results.on = on.report;

  // More than one page of open pull requests, and many unrelated branches.
  const paged = await control({ enabled: "true", padding: 130 });
  assert.deepEqual([...paged.requests].sort(), [...removable].sort());

  const unfinished = await control({ enabled: "true", verified: false });
  assert.deepEqual(unfinished.requests, []);
  assert.equal(unfinished.report, null);

  await mkdir("test-results/queue", { recursive: true });
  await writeFile(
    "test-results/queue/branch-sweep.json",
    JSON.stringify(
      { command: "node --test test/queue-branches.test.ts", needed, results },
      null,
      2,
    ) + "\n",
  );
});

test("a rejected branch deletion never fails the verified release", async () => {
  const one = await control({ enabled: "true", rejected: [batch("1")] });
  assert.equal(one.state.entries[5].phase, "verified");
  assert.deepEqual([...one.requests].sort(), [...removable].sort());
  assert.equal(one.report.deleted.length, removable.length - 1);
  assert.deepEqual(
    one.report.failed.map((item: { branch: string }) => item.branch),
    [batch("1")],
  );
  assert.match(one.stdout, /^::warning::/m);

  const all = await control({ enabled: "true", rejected: removable });
  assert.equal(all.state.entries[5].phase, "verified");
  assert.equal(all.requests.length, 3);
});
