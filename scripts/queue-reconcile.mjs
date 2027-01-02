import assert from "node:assert/strict";
import { ReleaseStoreError } from "./ci-store.mjs";
import { repository } from "../src/repository.ts";

// selected -> running while its workflow is live. On completion, exact success
// evidence -> verified; confirmed failed cleanup -> failed; unknown -> blocked.
// Only verified/clean failed releases release ownership. A repeated controller
// event never starts another paid acceptance run.
export function preAcceptanceCheckpoint(release, outcome) {
  return (
    outcome?.owner === release.owner &&
    outcome.sha === release.sha &&
    outcome.mainSha === release.mainSha &&
    outcome.tree === release.tree &&
    outcome.attempt === 1 &&
    ["selected", "preparing", "promoting"].includes(outcome.phase)
  );
}

// A rejected first test write cannot have started an agent or paid run.
// Older receipts recorded only the exact HTTP failure; keep that proof narrow.
export function rejectedAcceptanceSetup(acceptance, sha) {
  if (
    !acceptance ||
    acceptance.sha !== sha ||
    acceptance.passed !== false ||
    ["testId", "projectId", "agentId", "runId"].some((key) => acceptance[key])
  )
    return false;
  const legacy =
    /^Acceptance POST \/tests failed \((400|401|403|404|409|413|415|422)\)\.$/.exec(
      acceptance.error || "",
    );
  const failed =
    acceptance.failedRequest ||
    (legacy && { method: "POST", path: "/tests", status: Number(legacy[1]) });
  return (
    failed?.method === "POST" &&
    failed.path === "/tests" &&
    [400, 401, 403, 404, 409, 413, 415, 422].includes(failed.status)
  );
}

// Preflight rejection precedes the paid POST /runs request. Older Node
// assertion receipts have one exact message; recorded request intent blocks it.
export function rejectedAcceptancePreflight(acceptance, sha) {
  if (
    !acceptance ||
    acceptance.sha !== sha ||
    acceptance.passed !== false ||
    "runId" in acceptance ||
    ![undefined, false].includes(acceptance.runRequested) ||
    ![undefined, true].includes(acceptance.chargeStable) ||
    !["testId", "projectId", "agentId"].every(
      (key) =>
        typeof acceptance[key] === "string" &&
        acceptance[key].length > 0 &&
        acceptance[key].length <= 256,
    ) ||
    !["chargedMicros", "estimatedMicros"].every(
      (key) => acceptance[key] === undefined || acceptance[key] === 0,
    )
  )
    return false;
  if ("preflight" in acceptance) return acceptance.preflight?.ready === false;
  return /^Production acceptance preflight failed\.\s+false !== true\s*$/.test(
    acceptance.error || "",
  );
}

export function validateReleaseIdentity(release, receipt) {
  for (const key of ["sha", "mainSha", "tree"])
    assert.equal(receipt[key], release[key], `Release ${key} differs.`);
  assert.equal(receipt.queueOwner, release.owner);
  assert.equal(receipt.checkRunId, release.integrationRunId);
}
export function validateReleaseReceipts(release, receipt, acceptance) {
  validateReleaseIdentity(release, receipt);
  if (release.devSha) {
    assert.equal(
      receipt.discord?.commit,
      release.sha,
      "Discord source differs from the checked release.",
    );
    if (receipt.discord.transport === "http") {
      assert.equal(receipt.execution, "openai_hosted");
      assert.equal(receipt.discord.deploymentId, receipt.deploymentId);
      assert.equal(receipt.discord.deploymentId, receipt.canonicalDeploymentId);
      assert.equal(
        receipt.discord.url,
        "https://luxagent.dev/api/integrations/discord/interactions",
      );
      assert.equal(receipt.discord.status, 401);
      assert.equal(receipt.discord.unsignedRejected, true);
      assert.equal(receipt.discord.configured, true);
      assert.match(receipt.discord.applicationId || "", /^\d{15,22}$/);
    } else {
      // Retain validation for durable receipts from the retired Fly service.
      assert.equal(receipt.discord.transport, undefined);
      for (const key of ["sameMachine", "sameVolume", "cardVerified"])
        assert.equal(
          receipt.discord[key],
          true,
          `Discord ${key} is not confirmed.`,
        );
    }
  }
  assert.equal(receipt.promoted, true);
  assert.equal(receipt.canonicalVerified, true);
  if (release.liveAcceptance === false) {
    assert.equal(
      acceptance,
      undefined,
      "Deployment-only release has paid acceptance evidence.",
    );
    assert.equal(receipt.canonicalURL, "https://luxagent.dev");
    assert.equal(receipt.canonicalStatus, 200);
    assert(receipt.canonicalProjectId);
    assert(receipt.deploymentId);
    assert.equal(receipt.canonicalDeploymentId, receipt.deploymentId);
    return;
  }
  assert.equal(acceptance.sha, release.sha);
  for (const key of [
    "passed",
    "cleanupComplete",
    "recordsRemoved",
    "chargeStable",
  ])
    assert.equal(acceptance[key], true, `Acceptance ${key} is not confirmed.`);
}
function durableBundle(bundle) {
  // Keep the fields needed to resume and verify acceptance. Page bodies,
  // coverage payloads and cleanup inventories remain in the evidence artifact.
  const acceptance =
    bundle.acceptance &&
    Object.fromEntries(
      Object.entries(bundle.acceptance).filter(
        ([key]) => !["observation", "coverage", "cleanup"].includes(key),
      ),
    );
  return { ...bundle, acceptance };
}
export async function releaseBundles(cloud, release) {
  const bundles = [];
  if (release.receipt)
    bundles.push({
      receipt: release.receipt,
      acceptance: release.acceptance,
      outcome: release.outcome,
    });
  const artifacts = (await cloud.artifacts(release.owner, { release: true }))
    .filter(
      (a) =>
        !a.expired &&
        new RegExp(`^queue-production-${release.owner}-[0-9]+$`).test(a.name),
    )
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  for (const artifact of artifacts) {
    try {
      bundles.push(await cloud.downloadRelease(release.owner, artifact.name));
    } catch (error) {
      console.error(
        `Cannot read release evidence ${artifact.name}: ${error.message}`,
      );
    }
  }
  return bundles;
}
// A first workflow attempt can fail before it can write its own checkpoint.
// Trust only GitHub's complete job record with a known setup prefix and every
// production operation skipped. Unknown steps or partial records retain ownership.
function runnerSetupFailure(jobs, owner) {
  const deploys = jobs?.filter((job) => job.name === "deploy") || [];
  if (deploys.length !== 1) return null;
  const job = deploys[0];
  if (
    job.status !== "completed" ||
    !["failure", "cancelled"].includes(job.conclusion)
  )
    return null;
  const steps = job.steps || [];
  const checkpoint = steps.find((step) => step.name === "Record release start");
  if (!checkpoint) return null;
  const setupNames = new Set([
    "Set up job",
    "Set up runner",
    "Install the release tools",
    "Read the selected release identity",
  ]);
  // GitHub names these steps after the action and its version, which updates.
  const setupAction =
    /^Run (?:actions\/checkout|actions\/setup-node|oven-sh\/setup-bun)@[\w.-]+$/;
  const setup = steps.filter((step) => step.number < checkpoint.number);
  const failed = setup.find((step) =>
    ["failure", "cancelled"].includes(step.conclusion),
  );
  const work = [
    "Record release start",
    "Recover the same release attempt",
    "Check production access",
    "Install the checked service dependencies",
    "Prepare the selected production build",
    "Promote the selected production build",
    "Verify the released application and final billing",
  ];
  if (
    !failed ||
    !setup.every(
      (step) =>
        step.status === "completed" &&
        (setupNames.has(step.name) || setupAction.test(step.name)),
    ) ||
    !work.every((name) => {
      const matches = steps.filter((step) => step.name === name);
      return (
        matches.length === 1 &&
        matches[0].status === "completed" &&
        matches[0].conclusion === "skipped"
      );
    })
  )
    return null;
  return {
    owner,
    attempt: 1,
    jobId: job.id,
    failedStep: { name: failed.name, number: failed.number },
  };
}

export async function reconcileRelease(
  cloud,
  queue,
  state,
  { finishingOwner } = {},
) {
  const release = state.release;
  if (!release) return "idle";
  const run = await cloud.api(`/actions/runs/${release.owner}`);
  if (run.status !== "completed" && finishingOwner !== release.owner) {
    const elapsed =
      Date.now() - Date.parse(run.run_started_at || run.created_at);
    if (elapsed > 60 * 60 * 1000) {
      release.phase = "blocked";
      release.cleanupComplete = false;
      release.error =
        "The production workflow has been waiting or running for over one hour. Inspect its environment approval and jobs; ownership is retained until cleanup is known.";
      await queue.save();
      await cloud.releaseAlert(release, release.error);
      await queue.save();
      return "stalled";
    }
    return "running";
  }
  assert.equal(run.event, "workflow_dispatch");
  assert.equal(run.path, ".github/workflows/queue-release.yml");
  assert.equal(run.head_branch, "main");
  assert.equal(run.head_repository.full_name, repository);
  // A selection upload can fail after the queue has saved its owner. Only
  // GitHub can prove a skip when the private store cannot be checked.
  const bundles = await releaseBundles(cloud, release).catch((error) => {
    if (!(error instanceof ReleaseStoreError)) throw error;
    return null;
  });
  let setupFailure;
  if (
    run.run_attempt === 1 &&
    !bundles?.length &&
    !release.receipt &&
    !release.acceptance &&
    !release.outcome
  ) {
    const jobs = await cloud.api(
      `/actions/runs/${release.owner}/attempts/1/jobs?per_page=100`,
    );
    const deploys = jobs.jobs?.filter((job) => job.name === "deploy");
    if (
      deploys?.length === 1 &&
      jobs.total_count === jobs.jobs.length &&
      String(run.id) === release.owner &&
      deploys[0].run_id === run.id &&
      (deploys[0].run_attempt === undefined || deploys[0].run_attempt === 1) &&
      deploys[0].status === "completed" &&
      deploys[0].conclusion === "skipped"
    ) {
      await queue.deferRelease(release.owner);
      return "deferred";
    }
    setupFailure = runnerSetupFailure(jobs.jobs, release.owner);
  }
  if (!bundles)
    return blockRelease(
      cloud,
      queue,
      release,
      "Restore the release store and reconcile this attempt before retrying.",
    );
  const valid = [];
  for (const bundle of bundles) {
    try {
      validateReleaseIdentity(release, bundle.receipt);
      if (bundle.acceptance) assert.equal(bundle.acceptance.sha, release.sha);
      valid.push(bundle);
    } catch {
      /* Foreign or incomplete evidence cannot authorize a transition. */
    }
  }
  const runIds = new Set(
    bundles
      .filter((b) => b.acceptance?.sha === release.sha)
      .map((b) => b.acceptance?.runId)
      .filter(Boolean),
  );
  const conflict = runIds.size > 1;
  if (!conflict)
    for (const bundle of valid) {
      try {
        validateReleaseReceipts(release, bundle.receipt, bundle.acceptance);
      } catch {
        continue;
      }
      Object.assign(release, durableBundle(bundle));
      // finishRelease saves the evidence and verified state together. A second
      // immediate ref read can still return the parent of a just-written commit.
      await queue.finishRelease(release.owner, true, true, bundle.receipt);
      await cloud.cleanupRelease?.(
        state.entries.filter((e) => e.release?.owner === release.owner),
      );
      return "verified";
    }
  // Durable run identity must survive a later retry with an empty receipt.
  const bundle =
    valid.find(
      (b) =>
        b.acceptance?.passed === false &&
        b.acceptance?.cleanupComplete === true &&
        b.acceptance?.recordsRemoved === true,
    ) ||
    valid.find((b) => b.acceptance?.runId) ||
    valid[0];
  if (bundle && !conflict) Object.assign(release, durableBundle(bundle));
  // A first-attempt checkpoint or complete GitHub setup-failure record proves
  // no paid work started. Missing evidence and later attempts retain ownership.
  const beforeAcceptance =
    Boolean(setupFailure) ||
    (run.run_attempt === 1 &&
      !runIds.size &&
      bundles.some((b) => preAcceptanceCheckpoint(release, b.outcome)));
  if (beforeAcceptance) {
    release.outcome = bundles.find((b) => b.outcome)?.outcome;
    await queue.finishRelease(release.owner, false, true, {
      error: "The release failed before paid acceptance.",
      ...(setupFailure ? { setupFailure } : {}),
    });
    await cloud.releaseAlert(
      release,
      "Production preparation failed before paid acceptance. Fix the workflow before retrying.",
    );
    await queue.abandonRelease();
    return "failed";
  }
  const acceptance = release.acceptance;
  const clean =
    acceptance?.cleanupComplete === true && acceptance?.recordsRemoved === true;
  if (!conflict && clean && acceptance.passed === false) {
    await queue.finishRelease(release.owner, false, true, release.receipt);
    await cloud.releaseAlert(
      release,
      "Production acceptance failed; cleanup is confirmed. Review the failed release before retrying.",
    );
    await queue.abandonRelease();
    return "failed";
  }
  return blockRelease(
    cloud,
    queue,
    release,
    (conflict
      ? "Conflicting paid-run identities require operator review."
      : acceptance?.error) ||
      "The release workflow ended without complete deployment, billing, and cleanup evidence. Restore its receipts or verify cleanup before closing this release.",
  );
}

async function blockRelease(cloud, queue, release, message) {
  release.phase = "blocked";
  release.passed = false;
  release.cleanupComplete = false;
  release.error = message;
  await queue.save();
  await cloud.releaseAlert(release, release.error);
  await queue.save();
  return "blocked";
}

export async function closeAuditedRelease(
  cloud,
  queue,
  state,
  audit,
  auditRunId,
) {
  const release = state.release;
  assert(release, "No release needs recovery.");
  for (const key of ["owner", "sha", "mainSha", "tree", "integrationRunId"])
    assert.equal(audit[key], release[key], `Audit ${key} differs.`);
  assert.equal(audit.auditRunId, auditRunId);
  assert.equal(audit.passed, false);
  assert.equal(audit.cleanupComplete, true);
  assert.equal(audit.usageStable, true);
  const age = Date.now() - Date.parse(audit.completedAt);
  assert(
    Number.isFinite(age) && age >= 0 && age < 60 * 60 * 1000,
    "The cleanup audit is stale. Run recovery again.",
  );
  assert.equal(
    (await cloud.api(`/actions/runs/${release.owner}`)).status,
    "completed",
    "The release owner is still active.",
  );
  if (audit.setupRejected) {
    assert(
      rejectedAcceptanceSetup(release.acceptance, release.sha),
      "The original acceptance may have admitted paid work.",
    );
    assert.deepEqual(audit.runs, []);
    assert.deepEqual(audit.costs, []);
    Object.assign(release.acceptance, {
      testNotCreated: true,
      cleanupComplete: true,
      recordsRemoved: true,
      chargeStable: true,
      estimatedMicros: 0,
    });
  }
  release.cleanupAudit = audit;
  await queue.finishRelease(
    release.owner,
    false,
    true,
    release.receipt || {
      error:
        "Original acceptance receipts are unavailable; live cleanup was audited.",
    },
  );
  await queue.abandonRelease();
}
