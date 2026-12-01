import assert from "node:assert/strict";
import {
  preAcceptanceCheckpoint,
  rejectedAcceptancePreflight,
} from "./queue-reconcile.mjs";
export const acceptanceRunLimitCents = 25;
export const acceptanceRunLimitMicros = acceptanceRunLimitCents * 10000;
const legacyAcceptanceRunLimitMicros = 100000;
export function requireAcceptanceAllowance(
  value = process.env.LUX_RELEASE_ACCEPTANCE_ALLOWANCE_CENTS,
) {
  assert(
    typeof value === "string" && /^[0-9]+$/.test(value),
    "Set an approved LUX_RELEASE_ACCEPTANCE_ALLOWANCE_CENTS before paid production acceptance.",
  );
  const cents = Number(value);
  assert(
    Number.isSafeInteger(cents) && cents >= acceptanceRunLimitCents,
    `Production acceptance requires an approved allowance of at least ${acceptanceRunLimitCents} cents.`,
  );
  return cents;
}

// Admission is derived from operator configuration, never a second stored flag.
// Held -> ready when the hold clears and paid acceptance is disabled or funded.
/** @param {{QUEUE_PRODUCTION_HOLD?:string,QUEUE_ACCEPTANCE_ALLOWANCE_CENTS?:string,QUEUE_LIVE_ACCEPTANCE_ENABLED?:string}} env */
export function releaseAdmission(env = process.env) {
  if (env.QUEUE_PRODUCTION_HOLD === "true")
    return {
      state: "held",
      reason: "Production is on hold (QUEUE_PRODUCTION_HOLD=true).",
    };
  if (env.QUEUE_LIVE_ACCEPTANCE_ENABLED === "false")
    return { state: "ready", liveAcceptance: false };
  try {
    return {
      state: "ready",
      allowanceCents: requireAcceptanceAllowance(
        env.QUEUE_ACCEPTANCE_ALLOWANCE_CENTS || "",
      ),
    };
  } catch (error) {
    return { state: "held", reason: error.message };
  }
}

// A release owns one reservation. Stable final billing replaces that reservation;
// unknown cleanup keeps it, including failed attempts. Git-backed queue history
// owns the evidence, so no second mutable spending counter can drift or reset.
export function batchAcceptanceUsedMicros(state) {
  const owners = new Map();
  for (const release of [
    ...state.entries.map((entry) => entry.release),
    state.release,
    state.deployed,
  ]) {
    if (!release?.devSha) continue;
    if (release.liveAcceptance === false) {
      assert.equal(release.acceptanceReservedMicros, 0);
      assert(
        !release.acceptance,
        "Deployment-only releases cannot contain paid evidence.",
      );
      continue;
    }
    const reserved =
      release.acceptanceReservedMicros ?? legacyAcceptanceRunLimitMicros;
    assert(
      [legacyAcceptanceRunLimitMicros, acceptanceRunLimitMicros].includes(
        reserved,
      ),
      "Invalid acceptance reservation.",
    );
    assert(typeof release.owner === "string" && release.owner.length > 0);
    const paid = release.acceptance;
    const cost = paid?.chargedMicros ?? paid?.estimatedMicros;
    const knownCost = Number.isSafeInteger(cost) && cost >= 0;
    const settled =
      paid?.chargeStable === true &&
      paid.cleanupComplete === true &&
      paid.recordsRemoved === true &&
      knownCost;
    const deferred =
      release.phase === "deferred" && release.cleanupComplete === true;
    const setup = release.receipt?.setupFailure;
    const unstarted =
      release.phase === "failed" &&
      release.passed === false &&
      release.cleanupComplete === true &&
      !paid &&
      ["sha", "mainSha", "tree"].every(
        (key) =>
          typeof release[key] === "string" &&
          /^[a-f0-9]{40}$/.test(release[key]),
      ) &&
      (preAcceptanceCheckpoint(release, release.outcome) ||
        (setup?.owner === release.owner &&
          setup.attempt === 1 &&
          Number.isSafeInteger(setup.jobId) &&
          setup.jobId > 0 &&
          Number.isSafeInteger(setup.failedStep?.number) &&
          setup.failedStep.number > 0 &&
          typeof setup.failedStep.name === "string" &&
          setup.failedStep.name.length > 0));
    const outcome = release.outcome;
    const receipt = release.receipt;
    const rejectedPreflight =
      release.phase === "failed" &&
      release.passed === false &&
      release.cleanupComplete === true &&
      paid?.cleanupComplete === true &&
      paid.recordsRemoved === true &&
      rejectedAcceptancePreflight(paid, release.sha) &&
      ["sha", "mainSha", "tree"].every(
        (key) =>
          typeof release[key] === "string" &&
          /^[a-f0-9]{40}$/.test(release[key]) &&
          outcome?.[key] === release[key] &&
          receipt?.[key] === release[key],
      ) &&
      outcome?.owner === release.owner &&
      outcome.attempt === 1 &&
      outcome.phase === "accepting" &&
      receipt?.queueOwner === release.owner &&
      receipt.canonicalVerified === true &&
      receipt.promoted === true &&
      Number.isSafeInteger(release.integrationRunId) &&
      release.integrationRunId > 0 &&
      receipt.checkRunId === release.integrationRunId;
    const used =
      deferred || unstarted || rejectedPreflight
        ? 0
        : settled
          ? cost
          : Math.max(reserved, knownCost ? cost : 0);
    // Copies of one owner can occur on several PRs and on the active/deployed
    // records. Only confirmed final evidence can reduce its reservation.
    const previous = owners.get(release.owner);
    const final = settled || deferred || unstarted || rejectedPreflight;
    if (previous === undefined || (final && !previous.final))
      owners.set(release.owner, { used, final });
    else if (final === previous.final)
      owners.set(release.owner, { used: Math.max(previous.used, used), final });
  }
  const total = [...owners.values()].reduce((sum, cost) => sum + cost.used, 0);
  assert(Number.isSafeInteger(total));
  return total;
}

/** @param {{QUEUE_PRODUCTION_HOLD?:string,QUEUE_ACCEPTANCE_ALLOWANCE_CENTS?:string,QUEUE_LIVE_ACCEPTANCE_ENABLED?:string}} env */
export function batchReleaseAdmission(state, env = process.env) {
  const admission = releaseAdmission(env);
  if (admission.state === "held" || admission.liveAcceptance === false)
    return admission;
  const approvedMicros = admission.allowanceCents * 10000;
  assert(Number.isSafeInteger(approvedMicros));
  const usedMicros = batchAcceptanceUsedMicros(state);
  const remainingMicros = Math.max(0, approvedMicros - usedMicros);
  return {
    ...admission,
    approvedMicros,
    usedMicros,
    remainingMicros,
    ...(remainingMicros < acceptanceRunLimitMicros
      ? {
          state: "held",
          reason: `The approved acceptance budget cannot cover another $${(acceptanceRunLimitCents / 100).toFixed(2)} run.`,
        }
      : {}),
  };
}
