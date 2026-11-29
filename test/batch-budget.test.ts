// Failures: a per-release allowance becomes unlimited recurring spend; shared
// release entries count twice; a retry reserves twice; uncertain cleanup frees
// money; a hold starts CI anyway; malformed cost evidence increases allowance.
import test from "node:test";
import assert from "node:assert/strict";
import {
  batchReleaseAdmission,
  batchAcceptanceUsedMicros,
} from "../scripts/release-allowance.mjs";
const env = {
  QUEUE_ACCEPTANCE_ALLOWANCE_CENTS: "100",
  QUEUE_PRODUCTION_HOLD: "false",
};
const selected = (owner: string) => ({
  owner,
  devSha: "dev",
  acceptanceReservedMicros: 100000,
  phase: "selected",
});
const finished = (owner: string, cost: number) => ({
  ...selected(owner),
  phase: "verified",
  acceptance: {
    estimatedMicros: cost,
    chargeStable: true,
    cleanupComplete: true,
    recordsRemoved: true,
  },
});

test("automatic acceptance reserves within one total approved budget", () => {
  const state: any = {
    entries: Array.from({ length: 10 }, (_, i) => ({
      release: selected(String(i)),
    })),
    release: null,
  };
  assert.equal(batchAcceptanceUsedMicros(state), 1000000);
  assert.equal(batchReleaseAdmission(state, env).state, "held");
  state.entries.pop();
  assert.equal(batchReleaseAdmission(state, env).state, "held");
  state.entries.splice(-2);
  assert.equal(batchReleaseAdmission(state, env).state, "ready");
});

test("final stable charges replace a reservation without counting shared receipts twice", () => {
  const done = finished("done", 1234),
    active = selected("active");
  const state: any = {
    entries: [{ release: done }, { release: done }, { release: active }],
    deployed: done,
    release: active,
  };
  assert.equal(batchAcceptanceUsedMicros(state), 101234);
  assert.equal(batchReleaseAdmission(state, env).state, "ready");
});

test("unknown cleanup retains the reservation and a deferred deployment costs nothing", () => {
  const failed: any = finished("failed", 1234);
  failed.acceptance.cleanupComplete = false;
  const deferred = {
    ...selected("deferred"),
    phase: "deferred",
    cleanupComplete: true,
  };
  assert.equal(
    batchAcceptanceUsedMicros({
      entries: [{ release: failed }, { release: deferred }],
    }),
    100000,
  );
});

test("legacy releases are excluded from the separately configured remaining batch allowance", () => {
  assert.equal(
    batchAcceptanceUsedMicros({
      entries: [
        { release: { owner: "legacy", acceptance: { estimatedMicros: 500 } } },
      ],
    }),
    0,
  );
});

test("production holds and missing allowance still block automatic admission", () => {
  assert.equal(
    batchReleaseAdmission(
      { entries: [] },
      { ...env, QUEUE_PRODUCTION_HOLD: "true" },
    ).state,
    "held",
  );
  assert.equal(batchReleaseAdmission({ entries: [] }, {}).state, "held");
});

test("malformed reservations cannot manufacture available money", () => {
  assert.throws(() =>
    batchAcceptanceUsedMicros({
      entries: [
        { release: { ...selected("bad"), acceptanceReservedMicros: -1 } },
      ],
    }),
  );
  assert.throws(() =>
    batchAcceptanceUsedMicros({
      entries: [
        { release: { ...selected("bad"), acceptanceReservedMicros: 1 } },
      ],
    }),
  );
});

test("batch ownership itself enforces the remaining approved total", async () => {
  const { Queue } = await import("../scripts/queue-core.mjs");
  const entry = (number: number) => ({
    number,
    head: String(number),
    devSha: String(number),
    phase: "merged",
    candidate: { sha: String(number), tree: "tree" },
    mainSha: "main",
    integrationRunId: number,
  });
  const state: any = { version: 1, entries: [entry(1)], release: null };
  const q = new Queue({ save: async () => {} }, state, {
    batchOnly: true,
    acceptanceAllowanceCents: "25",
  });
  const first = await q.selectRelease("first");
  assert.equal(first!.acceptanceReservedMicros, 250000);
  state.entries[0].phase = "verified";
  state.entries[0].release = { ...first };
  state.release = null;
  state.entries.push(entry(2));
  assert.equal(await q.selectRelease("second"), null);
  assert.equal(state.entries[1].phase, "merged");
});

test("historical and native reservations preserve their own limits and known overruns consume allowance", () => {
  const native = { ...selected("native"), acceptanceReservedMicros: 250000 };
  const legacy = selected("legacy");
  assert.equal(
    batchAcceptanceUsedMicros({
      entries: [{ release: legacy }, { release: native }, { release: native }],
    }),
    350000,
  );
  const overrun = finished("overrun", 350000);
  assert.equal(
    batchAcceptanceUsedMicros({ entries: [{ release: overrun }] }),
    350000,
  );
  overrun.acceptance.chargeStable = false;
  assert.equal(
    batchAcceptanceUsedMicros({ entries: [{ release: overrun }] }),
    350000,
  );
  assert.equal(
    batchReleaseAdmission(
      { entries: [{ release: overrun }] },
      { QUEUE_ACCEPTANCE_ALLOWANCE_CENTS: "50" },
    ).state,
    "held",
  );
});

// Confirmed source-bound preparation failures spent no acceptance allowance.
// Foreign or later-attempt proof, admitted work, and unknown cleanup must
// retain their reservations; repeated owner copies must not count twice.
test("only confirmed first-attempt preparation failures release unused acceptance reservations", () => {
  const base = {
    ...selected("no-paid-work"),
    sha: "a".repeat(40),
    mainSha: "b".repeat(40),
    tree: "c".repeat(40),
    phase: "failed",
    passed: false,
    cleanupComplete: true,
  };
  const outcome = {
    owner: base.owner,
    sha: base.sha,
    mainSha: base.mainSha,
    tree: base.tree,
    attempt: 1,
    phase: "preparing",
  };
  const setupFailure = {
    owner: base.owner,
    attempt: 1,
    jobId: 7,
    failedStep: { name: "Run oven-sh/setup-bun@v2", number: 6 },
  };
  const used = (release: any) =>
    batchAcceptanceUsedMicros({
      entries: [{ release: selected(base.owner) }, { release }, { release }],
      release: selected(base.owner),
    });
  assert.equal(used({ ...base, outcome }), 0);
  assert.equal(used({ ...base, receipt: { setupFailure } }), 0);
  for (const override of [
    { cleanupComplete: false },
    { passed: true },
    { acceptance: { runId: "admitted" } },
    { outcome: { ...outcome, owner: "foreign" } },
    { outcome: { ...outcome, sha: "foreign" } },
    { outcome: { ...outcome, mainSha: "foreign" } },
    { outcome: { ...outcome, tree: "foreign" } },
    { outcome: { ...outcome, attempt: 2 } },
    { outcome: { ...outcome, phase: "accepting" } },
    { sha: undefined, outcome: { ...outcome, sha: undefined } },
  ])
    assert.equal(used({ ...base, outcome, ...override }), 100000);
  for (const proof of [
    undefined,
    { ...setupFailure, owner: "foreign" },
    { ...setupFailure, attempt: 2 },
    { ...setupFailure, jobId: 0 },
    { ...setupFailure, failedStep: undefined },
  ])
    assert.equal(used({ ...base, receipt: { setupFailure: proof } }), 100000);
});

// A rejected preflight cannot issue the paid run request. Unknown admission,
// foreign checkpoints, positive costs and incomplete cleanup retain the reserve.
test("source-bound preflight rejection releases only a never-requested run reservation", () => {
  const base: any = {
    ...selected("preflight-rejected"),
    sha: "a".repeat(40),
    mainSha: "b".repeat(40),
    tree: "c".repeat(40),
    phase: "failed",
    passed: false,
    cleanupComplete: true,
    integrationRunId: 7,
    acceptance: {
      sha: "a".repeat(40),
      passed: false,
      testId: "test",
      projectId: "project",
      agentId: "agent",
      error: "Production acceptance preflight failed.\n\nfalse !== true\n",
      cleanupComplete: true,
      recordsRemoved: true,
    },
  };
  base.outcome = {
    owner: base.owner,
    sha: base.sha,
    mainSha: base.mainSha,
    tree: base.tree,
    attempt: 1,
    phase: "accepting",
  };
  base.receipt = {
    sha: base.sha,
    mainSha: base.mainSha,
    tree: base.tree,
    queueOwner: base.owner,
    checkRunId: 7,
    promoted: true,
    canonicalVerified: true,
  };
  const used = (release: any) =>
    batchAcceptanceUsedMicros({
      entries: [{ release: selected(base.owner) }, { release }, { release }],
      release: selected(base.owner),
    });
  assert.equal(used(base), 0);
  const modern = {
    ...base.acceptance,
    error: "Rejected by hosted policy",
    preflight: { ready: false, checks: [] },
  };
  assert.equal(used({ ...base, acceptance: modern }), 0);
  for (const override of [
    { phase: "selected" },
    { passed: true },
    { cleanupComplete: false },
    { sha: "foreign" },
    { outcome: { ...base.outcome, owner: "foreign" } },
    { outcome: { ...base.outcome, sha: "foreign" } },
    { outcome: { ...base.outcome, mainSha: "foreign" } },
    { outcome: { ...base.outcome, tree: "foreign" } },
    { outcome: { ...base.outcome, attempt: 2 } },
    { outcome: { ...base.outcome, phase: "promoting" } },
    { receipt: { ...base.receipt, sha: "foreign" } },
    { receipt: { ...base.receipt, mainSha: "foreign" } },
    { receipt: { ...base.receipt, tree: "foreign" } },
    { receipt: { ...base.receipt, queueOwner: "foreign" } },
    { receipt: { ...base.receipt, checkRunId: 8 } },
    { receipt: { ...base.receipt, canonicalVerified: false } },
    { receipt: { ...base.receipt, promoted: false } },
    { integrationRunId: 0 },
  ])
    assert.equal(used({ ...base, ...override }), 100000);
  for (const change of [
    { sha: "foreign" },
    { passed: true },
    { runId: "run" },
    { runId: null },
    { runRequested: true },
    { runRequested: "unknown" },
    { cleanupComplete: false },
    { recordsRemoved: false },
    { chargeStable: false },
    { chargedMicros: 1 },
    { estimatedMicros: 1 },
    { estimatedMicros: -1 },
    { error: "Acceptance POST /agents/agent/runs failed (502)." },
    { preflight: { ready: true } },
    { testId: undefined },
  ])
    assert.equal(
      used({ ...base, acceptance: { ...base.acceptance, ...change } }),
      100000,
    );
  assert.equal(
    used({ ...base, acceptance: { ...modern, runRequested: true } }),
    100000,
  );
  assert.equal(
    batchAcceptanceUsedMicros({
      entries: [{ release: finished(base.owner, 500) }, { release: base }],
    }),
    500,
  );
});
