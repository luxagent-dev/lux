// Failure cases: completed jobs retain ownership; missing evidence implies safe
// cleanup; another source/owner is accepted; a later empty retry hides success;
// notifications lose committed state; holds acquire ownership; retries pay twice.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { Queue, emptyState } from "../scripts/queue-core.mjs";
import {
  reconcileRelease,
  validateReleaseReceipts,
} from "../scripts/queue-reconcile.mjs";

const selected = () => ({
  owner: "123",
  sha: "a".repeat(40),
  mainSha: "b".repeat(40),
  tree: "c".repeat(40),
  integrationRunId: 10,
  prs: [1],
  heads: ["head"],
  selectedAt: "2026-10-27T00:00:00Z",
});
function artifactList(names: string[]) {
  return names.map((name, index) => ({
    name,
    runId: 123,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
    expired: false,
  }));
}
function fixture() {
  const release = selected(),
    state = emptyState();
  state.release = release;
  state.entries.push({
    number: 1,
    head: "head",
    phase: "releasing",
    queuedAt: "now",
    separateRelease: false,
  });
  const receipt = {
    sha: release.sha,
    mainSha: release.mainSha,
    tree: release.tree,
    queueOwner: release.owner,
    checkRunId: 10,
    promoted: true,
    canonicalVerified: true,
  };
  const acceptance = {
    sha: release.sha,
    runId: "paid-once",
    passed: true,
    cleanupComplete: true,
    recordsRemoved: true,
    chargeStable: true,
  };
  const bundles = new Map<string, object>();
  let saves = 0,
    alerts = 0;
  const cloud = {
    save: async () => {
      saves++;
    },
    status: async () => {},
    releaseAlert: async () => {
      alerts++;
    },
    artifacts: async () => artifactList([...bundles.keys()]),
    api: async (_path: string) => ({
      id: 123,
      status: "completed",
      run_attempt: 2,
      event: "workflow_dispatch",
      path: ".github/workflows/queue-release.yml",
      head_branch: "main",
      head_repository: { full_name: "luxagent-dev/lux" },
    }),
    downloadRelease: async (_id: string, name: string) => bundles.get(name),
  };
  const queue = new Queue(cloud, state);
  return {
    release,
    state,
    receipt,
    acceptance,
    bundles,
    cloud,
    queue,
    counts: () => ({ saves, alerts }),
  };
}
// Deployment-only releases still require exact promotion and canonical HTTP
// evidence. Missing mode means legacy paid acceptance; paid evidence cannot hide.
test("deployment-only release finishes without a paid receipt, retaining exact deployment evidence", async () => {
  const f = fixture();
  Object.assign(f.release, { liveAcceptance: false });
  Object.assign(f.receipt, {
    canonicalURL: "https://luxagent.dev",
    canonicalStatus: 200,
    canonicalProjectId: "project",
    canonicalDeploymentId: "deployment",
    deploymentId: "deployment",
  });
  f.bundles.set("queue-production-123-1", { receipt: f.receipt });
  assert.equal(await reconcileRelease(f.cloud, f.queue, f.state), "verified");
  assert.equal(f.state.release, null);
  assert.equal(f.state.deployed?.acceptance, undefined);
  for (const changes of [
    { canonicalStatus: 503 },
    { promoted: false },
    { canonicalDeploymentId: "other" },
    { canonicalURL: "https://other.test" },
  ])
    assert.throws(() =>
      validateReleaseReceipts(
        f.release,
        { ...f.receipt, ...changes },
        undefined,
      ),
    );
  assert.throws(() =>
    validateReleaseReceipts(f.release, f.receipt, f.acceptance),
  );
  assert.throws(() =>
    validateReleaseReceipts(
      { ...f.release, liveAcceptance: undefined },
      f.receipt,
      undefined,
    ),
  );
});
test("completed release recovers an earlier success, persists evidence, and releases ownership once", async () => {
  const f = fixture();
  f.bundles.set("queue-production-123-1", {
    receipt: f.receipt,
    acceptance: f.acceptance,
  });
  f.bundles.set("queue-production-123-2", {});
  const snapshots: (typeof f.state)[] = [];
  f.cloud.save = async () => {
    snapshots.push(structuredClone(f.state));
  };
  assert.equal(await reconcileRelease(f.cloud, f.queue, f.state), "verified");
  assert.equal(snapshots[0]?.release, null);
  assert.equal(snapshots[0]?.deployed?.acceptance?.runId, "paid-once");
  assert.equal(snapshots[0]?.entries[0]?.phase, "verified");
  assert.equal(f.state.release, null);
  assert.equal(f.state.deployed?.acceptance?.runId, "paid-once");
  assert.equal(f.state.entries[0]?.phase, "verified");
  assert.equal(await reconcileRelease(f.cloud, f.queue, f.state), "idle");
  await mkdir("test-results/release-lifecycle", { recursive: true });
  await writeFile(
    "test-results/release-lifecycle/recovery.json",
    JSON.stringify(
      {
        command: "node --test test/release-lifecycle.test.ts",
        paidCalls: 0,
        state: f.state,
      },
      null,
      2,
    ),
  );
});
test("missing or foreign evidence blocks visibly and never implies cleanup", async () => {
  for (const kind of ["missing", "owner", "source", "cleanup", "billing"]) {
    const f = fixture();
    if (kind !== "missing")
      f.bundles.set("queue-production-123-1", {
        receipt: {
          ...f.receipt,
          ...(kind === "owner"
            ? { queueOwner: "other" }
            : kind === "source"
              ? { sha: "other" }
              : {}),
        },
        acceptance: {
          ...f.acceptance,
          ...(kind === "cleanup"
            ? { cleanupComplete: false }
            : kind === "billing"
              ? { chargeStable: false }
              : {}),
        },
      });
    assert.equal(await reconcileRelease(f.cloud, f.queue, f.state), "blocked");
    assert.equal(f.state.release?.phase, "blocked");
    assert.equal(f.state.release?.cleanupComplete, false);
    assert(f.state.release?.error);
    assert.equal(f.counts().alerts, 1);
  }
});
test("durable evidence survives expired artifacts and notification failure", async () => {
  const f = fixture();
  Object.assign(f.release, { receipt: f.receipt, acceptance: f.acceptance });
  f.cloud.status = async () => {
    throw Error("check service unavailable");
  };
  await assert.rejects(reconcileRelease(f.cloud, f.queue, f.state));
  assert.equal(f.state.release, null);
  assert.equal(f.state.deployed?.acceptance?.runId, "paid-once");
  assert(f.counts().saves > 0);
});
test("confirmed failed acceptance releases its lease without retrying paid work", async () => {
  const f = fixture();
  f.bundles.set("queue-production-123-1", {
    receipt: f.receipt,
    acceptance: { ...f.acceptance, passed: false, error: "homepage failed" },
  });
  assert.equal(await reconcileRelease(f.cloud, f.queue, f.state), "failed");
  assert.equal(f.state.release, null);
  assert.equal(f.state.entries[0]?.phase, "release-failed");
  assert.equal(f.state.entries[0]?.release?.acceptance?.runId, "paid-once");
});
test("active runs and holds do not acquire or displace release ownership", async () => {
  const f = fixture();
  f.cloud.api = async () => ({ status: "in_progress" }) as never;
  assert.equal(await reconcileRelease(f.cloud, f.queue, f.state), "running");
  assert.equal(f.counts().saves, 0);
  const g = fixture();
  g.state.release = null;
  g.state.entries[0]!.phase = "merged";
  assert.equal(await g.queue.selectRelease("456", { held: true }), null);
  assert.equal(g.state.release, null);
});
test("receipt identity and successful billing/cleanup are required independently", () => {
  const f = fixture();
  validateReleaseReceipts(f.release, f.receipt, f.acceptance);
  for (const key of [
    "sha",
    "mainSha",
    "tree",
    "queueOwner",
    "checkRunId",
    "promoted",
    "canonicalVerified",
  ])
    assert.throws(() =>
      validateReleaseReceipts(
        f.release,
        { ...f.receipt, [key]: null },
        f.acceptance,
      ),
    );
  for (const key of [
    "sha",
    "passed",
    "cleanupComplete",
    "recordsRemoved",
    "chargeStable",
  ])
    assert.throws(() =>
      validateReleaseReceipts(f.release, f.receipt, {
        ...f.acceptance,
        [key]: null,
      }),
    );
});
test("a first-attempt failure before paid acceptance releases ownership with its failure evidence", async () => {
  const f = fixture();
  f.cloud.artifacts = async () => artifactList(["queue-production-123-1"]);
  f.cloud.api = async (_path: string) => ({
    id: 123,
    status: "completed",
    run_attempt: 1,
    event: "workflow_dispatch",
    path: ".github/workflows/queue-release.yml",
    head_branch: "main",
    head_repository: { full_name: "luxagent-dev/lux" },
  });
  f.bundles.set("queue-production-123-1", {
    outcome: {
      owner: "123",
      sha: f.release.sha,
      mainSha: f.release.mainSha,
      tree: f.release.tree,
      attempt: 1,
      phase: "selected",
    },
  });
  assert.equal(await reconcileRelease(f.cloud, f.queue, f.state), "failed");
  assert.equal(f.state.release, null);
  assert.equal(f.state.entries[0]?.release?.cleanupComplete, true);
});
test("a later retry cannot use a pre-acceptance marker to erase uncertain paid work", async () => {
  const f = fixture();
  f.bundles.set("queue-production-123-2", {
    outcome: {
      owner: "123",
      sha: f.release.sha,
      mainSha: f.release.mainSha,
      tree: f.release.tree,
      attempt: 2,
      phase: "selected",
    },
  });
  assert.equal(await reconcileRelease(f.cloud, f.queue, f.state), "blocked");
  assert.equal(f.state.release?.cleanupComplete, false);
});
test("one successful receipt cannot hide another paid run with uncertain cleanup", async () => {
  const f = fixture();
  f.bundles.set("queue-production-123-1", {
    receipt: f.receipt,
    acceptance: f.acceptance,
  });
  f.bundles.set("queue-production-123-2", {
    receipt: f.receipt,
    acceptance: {
      ...f.acceptance,
      runId: "another-paid-run",
      passed: false,
      cleanupComplete: false,
    },
  });
  assert.equal(await reconcileRelease(f.cloud, f.queue, f.state), "blocked");
  assert.equal(f.state.release?.cleanupComplete, false);
});
test("closing an audited lease requires matching identity, a current audit, and a completed owner", async () => {
  const { closeAuditedRelease } =
    await import("../scripts/queue-reconcile.mjs");
  for (const failure of [
    "none",
    "owner",
    "source",
    "cleanup",
    "usage",
    "audit-run",
    "stale",
    "active",
  ]) {
    const f = fixture();
    const audit = {
      ...f.release,
      auditRunId: "456",
      cleanupComplete: true,
      usageStable: true,
      passed: false,
      completedAt: new Date().toISOString(),
    };
    if (failure === "owner") audit.owner = "other";
    if (failure === "source") audit.sha = "other";
    if (failure === "cleanup") audit.cleanupComplete = false;
    if (failure === "usage") audit.usageStable = false;
    if (failure === "audit-run") audit.auditRunId = "other";
    if (failure === "stale") audit.completedAt = "2020-01-01T00:00:00Z";
    if (failure === "active")
      f.cloud.api = async () => ({ status: "in_progress" }) as never;
    if (failure === "none") {
      await closeAuditedRelease(f.cloud, f.queue, f.state, audit, "456");
      assert.equal(f.state.release, null);
      assert.equal(f.state.entries[0]?.phase, "release-failed");
    } else {
      await assert.rejects(
        closeAuditedRelease(f.cloud, f.queue, f.state, audit, "456"),
      );
      assert.equal(f.state.release?.owner, "123");
    }
  }
});
test("a stalled live workflow raises an alert while retaining ownership and cleanup uncertainty", async () => {
  const f = fixture();
  f.cloud.api = async () =>
    ({ status: "waiting", run_started_at: "2026-01-01T00:00:00Z" }) as never;
  assert.equal(await reconcileRelease(f.cloud, f.queue, f.state), "stalled");
  assert.equal(f.state.release?.phase, "blocked");
  assert.equal(f.state.release?.cleanupComplete, false);
  assert.equal(f.counts().alerts, 1);
});
test("a hold applied after selection defers work only when GitHub proves the first deployment job was skipped", async () => {
  const f = fixture();
  f.cloud.artifacts = async () => [];
  f.cloud.api = async (path: string) =>
    path.includes("/jobs?")
      ? ({
          total_count: 1,
          jobs: [
            {
              name: "deploy",
              run_id: 123,
              status: "completed",
              conclusion: "skipped",
            },
          ],
        } as never)
      : {
          id: 123,
          status: "completed",
          run_attempt: 1,
          event: "workflow_dispatch",
          path: ".github/workflows/queue-release.yml",
          head_branch: "main",
          head_repository: { full_name: "luxagent-dev/lux" },
        };
  assert.equal(await reconcileRelease(f.cloud, f.queue, f.state), "deferred");
  assert.equal(f.state.release, null);
  assert.equal(f.state.entries[0]?.phase, "merged");
  assert.equal(await f.queue.selectRelease("123"), null);
});
test("an old workflow retry cannot claim new changes after its deferred lease was replaced", async () => {
  const f = fixture();
  f.state.release = null;
  const entry = f.state.entries[0]!;
  entry.phase = "merged";
  entry.release = { ...f.release, owner: "successor" };
  entry.candidate = { sha: "new", tree: "tree", base: "base", head: "head" };
  entry.mainSha = "new-main";
  assert.equal(await f.queue.selectRelease("old-owner", { attempt: 2 }), null);
});
test("durable recovery keeps run identity and proof without copying page bodies into queue history", async () => {
  const f = fixture();
  f.bundles.set("queue-production-123-1", {
    receipt: f.receipt,
    acceptance: {
      ...f.acceptance,
      observation: { body: "page text" },
      coverage: [{ evidenceIds: ["browser"] }],
      cleanup: [{ sessions: [] }],
    },
  });
  await reconcileRelease(f.cloud, f.queue, f.state);
  const saved = f.state.deployed!.acceptance!;
  assert.equal(saved.runId, "paid-once");
  assert.equal(saved.chargeStable, true);
  assert.equal(Object.hasOwn(saved, "observation"), false);
  assert.equal(Object.hasOwn(saved, "coverage"), false);
});

// Failure: a scheduled web release is marked verified while Discord still runs
// an older source, or its update replaced the durable machine or volume.
test("scheduled releases require matching Discord deployment evidence", () => {
  const release: any = {
    owner: "batch",
    sha: "source",
    mainSha: "main",
    tree: "tree",
    integrationRunId: 1,
    devSha: "dev",
  };
  const receipt: any = {
    queueOwner: "batch",
    sha: "source",
    mainSha: "main",
    tree: "tree",
    checkRunId: 1,
    promoted: true,
    canonicalVerified: true,
  };
  const acceptance: any = {
    sha: "source",
    passed: true,
    cleanupComplete: true,
    recordsRemoved: true,
    chargeStable: true,
  };
  assert.throws(() => validateReleaseReceipts(release, receipt, acceptance));
  receipt.discord = {
    commit: "source",
    sameMachine: true,
    sameVolume: true,
    cardVerified: true,
  };
  validateReleaseReceipts(release, receipt, acceptance);
  for (const bad of [
    { commit: "older" },
    { sameMachine: false },
    { sameVolume: false },
    { cardVerified: false },
  ])
    assert.throws(() =>
      validateReleaseReceipts(
        release,
        { ...receipt, discord: { ...receipt.discord, ...bad } },
        acceptance,
      ),
    );
});

// HTTP Discord shares the checked Vercel deployment. A different source,
// deployment, route, or response cannot stand in for its signature check.
test("HTTP Discord release evidence binds signature rejection to the checked deployment", () => {
  const release = { ...selected(), devSha: "dev", liveAcceptance: false };
  const receipt: any = {
    sha: release.sha,
    mainSha: release.mainSha,
    tree: release.tree,
    queueOwner: release.owner,
    checkRunId: release.integrationRunId,
    execution: "openai_hosted",
    promoted: true,
    canonicalVerified: true,
    canonicalURL: "https://luxagent.dev",
    canonicalStatus: 200,
    canonicalProjectId: "project",
    canonicalDeploymentId: "deployment",
    deploymentId: "deployment",
    discord: {
      transport: "http",
      commit: release.sha,
      deploymentId: "deployment",
      url: "https://luxagent.dev/api/integrations/discord/interactions",
      status: 401,
      unsignedRejected: true,
      configured: true,
      applicationId: "900000000000000001",
    },
  };
  validateReleaseReceipts(release, receipt, undefined);
  for (const bad of [
    { commit: "other" },
    { deploymentId: "other" },
    { transport: "other" },
    { url: "https://other.test/api/integrations/discord/interactions" },
    { status: 404 },
    { status: 503 },
    { status: 200 },
    { unsignedRejected: false },
    { configured: false },
    { applicationId: undefined },
  ])
    assert.throws(() =>
      validateReleaseReceipts(
        release,
        { ...receipt, discord: { ...receipt.discord, ...bad } },
        undefined,
      ),
    );
});

// A setup failure may release ownership only with first-attempt GitHub proof:
// missing steps, unknown setup, active work, later retries, or deployment must
// retain the lease rather than infer that paid work never started.
test("first-attempt runner setup failures release ownership only with complete skipped-work proof", async () => {
  for (const mode of [
    "setup-failed",
    "missing-step",
    "unknown-setup",
    "unknown-action",
    "started",
    "active",
    "retry",
    "duplicate",
  ]) {
    const f = fixture();
    const names = [
      "Set up job",
      "Run actions/checkout@v5",
      "Run actions/setup-node@0057852bfaa89a56745cba8c7296529d2fc39830",
      "Run oven-sh/setup-bun@v2.1.0",
      "Record release start",
      "Recover the same release attempt",
      "Check production access",
      "Install the checked service dependencies",
      "Prepare the selected production build",
      "Promote the selected production build",
      "Verify the released application and final billing",
    ];
    const steps = names.map((name, index) => ({
      name,
      number: index + 1,
      status: "completed",
      conclusion: index < 3 ? "success" : index === 3 ? "failure" : "skipped",
    }));
    if (mode === "missing-step") steps.pop();
    if (mode === "unknown-setup") steps[0]!.name = "Run an unknown script";
    if (mode === "unknown-action") steps[1]!.name = "Run actions/other@v5";
    if (mode === "started") steps.at(-1)!.conclusion = "success";
    const job = {
      id: 7,
      name: "deploy",
      status: mode === "active" ? "in_progress" : "completed",
      conclusion: "failure",
      steps,
    };
    const api = f.cloud.api;
    f.cloud.api = async (path: string) =>
      path.includes("/jobs?")
        ? ({ jobs: mode === "duplicate" ? [job, job] : [job] } as never)
        : {
            ...(await api(path)),
            ...(path === "/actions/runs/123"
              ? { run_attempt: mode === "retry" ? 2 : 1 }
              : {}),
          };
    assert.equal(
      await reconcileRelease(f.cloud, f.queue, f.state),
      mode === "setup-failed" ? "failed" : "blocked",
      mode,
    );
    if (mode === "setup-failed") {
      assert.equal(f.state.release, null);
      assert.equal(f.state.entries[0]!.phase, "release-failed");
      assert.equal(f.state.entries[0]!.release!.passed, false);
      assert.equal(f.state.entries[0]!.release!.cleanupComplete, true);
      const proof = f.state.entries[0]!.release!.receipt as any;
      assert.equal(proof.setupFailure.owner, "123");
      assert.equal(proof.setupFailure.attempt, 1);
      assert.equal(proof.setupFailure.jobId, 7);
      assert.equal(await reconcileRelease(f.cloud, f.queue, f.state), "idle");
    } else assert.equal(f.state.release?.cleanupComplete, false);
  }
});
