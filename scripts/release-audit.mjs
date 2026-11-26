import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import { rejectedAcceptanceSetup } from "./queue-reconcile.mjs";
import { GithubQueue } from "./queue-github.mjs";
const cloud = new GithubQueue({ readToken: process.env.GH_TOKEN });
const state = await cloud.load();
const diagnosticRunId = process.env.RELEASE_DIAGNOSTIC_RUN_ID;
if (diagnosticRunId) {
  assert.match(
    diagnosticRunId,
    /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/,
  );
  const source = [
    ...state.entries.map((entry) => entry.release),
    state.release,
    state.deployed,
  ].find((release) => release?.acceptance?.runId === diagnosticRunId);
  assert(source, "Only a recorded acceptance run can be diagnosed.");
  const token = process.env.LUX_RELEASE_API_TOKEN;
  assert(token?.startsWith("lux_"), "Missing the acceptance account token.");
  const origin = `https://luxagent.dev/api/v1/runs/${diagnosticRunId}`;
  const detail = await get(origin, token);
  assert.equal(detail.run.id, diagnosticRunId);
  assert.equal(detail.run.snapshot.agent.name, `release-${source.sha}`);
  const run = Object.fromEntries(
    [
      "id",
      "state",
      "stopReason",
      "error",
      "createdAt",
      "deadline",
      "vanillaStartedAt",
      "completedAt",
      "sessionId",
      "sessionCreating",
      "nativeArtifactsSaved",
      "nativeCleanupAttempts",
      "vanillaResult",
      "remoteClosed",
    ].map((key) => [key, detail.run[key]]),
  );
  const [cost, trace] = await Promise.all([
    get(`${origin}/cost`, token),
    get(`${origin}/trace`, token),
  ]);
  await writeFile(
    "release-cleanup-audit.json",
    JSON.stringify(
      {
        kind: "acceptance_run_diagnostics",
        readOnly: true,
        sourceSha: source.sha,
        run,
        events: detail.events,
        evidence: detail.evidence,
        cost,
        trace,
        inspectedAt: new Date().toISOString(),
      },
      null,
      2,
    ) + "\n",
  );
  console.log(
    "Read-only acceptance diagnostics saved. No sessions or resources were created.",
  );
  process.exit(0);
}
const release = state.release;
assert(release, "No release needs auditing.");
assert.equal(
  (await cloud.api(`/actions/runs/${release.owner}`)).status,
  "completed",
  "The original release is still active.",
);
for (const key of [
  "VERCEL_TOKEN",
  "VERCEL_ORG_ID",
  "VERCEL_PROJECT_ID",
  "LUX_RELEASE_API_TOKEN",
  "FLY_APP",
  "FLY_API_TOKEN",
])
  assert(process.env[key], `Missing ${key}.`);
assert.match(process.env.FLY_APP, /^lux-[a-z0-9-]+$/);
async function get(url, token) {
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${token}` },
    redirect: "error",
    signal: AbortSignal.timeout(30000),
  });
  assert(response.ok, `Recovery inspection failed (${response.status}).`);
  return response.json();
}
const vercel = (path) =>
  get(
    `https://api.vercel.com${path}?teamId=${encodeURIComponent(process.env.VERCEL_ORG_ID)}`,
    process.env.VERCEL_TOKEN,
  );
const account = (path) =>
  get(`https://luxagent.dev/api/v1${path}`, process.env.LUX_RELEASE_API_TOKEN);
const alias = await vercel("/v4/aliases/luxagent.dev");
assert.equal(alias.projectId, process.env.VERCEL_PROJECT_ID);
const deployment = await vercel(
  `/v13/deployments/${encodeURIComponent(alias.deploymentId)}`,
);
assert.equal(deployment.projectId, process.env.VERCEL_PROJECT_ID);
assert.equal(deployment.readyState, "READY");
assert.match(deployment.meta.luxSourceSha, /^[a-f0-9]{40}$/);
assert.match(deployment.meta.luxMainSha, /^[a-f0-9]{40}$/);
if (deployment.meta.luxSourceSha === release.sha)
  assert.equal(deployment.meta.luxMainSha, release.mainSha);
// A different deployed source cannot prove acceptance; only original-run cleanup can close this failed lease.
const prefix = `release-${release.sha}`;
const tests = await account("/tests");
assert(Array.isArray(tests));
const matching = tests.filter((t) => t.name === prefix);
const setupRejected =
  !matching.length && rejectedAcceptanceSetup(release.acceptance, release.sha);
assert(
  matching.length || setupRejected,
  "No source-bound acceptance test remains. Restore operator evidence; do not assume cleanup.",
);
if (setupRejected) {
  for (const kind of ["projects", "agents"]) {
    const records = await account(`/${kind}`);
    assert(
      !records.some((record) => record.name === prefix),
      "Source-bound setup records still need cleanup.",
    );
  }
}
const reports = [];
for (const test of matching) {
  const report = await account(`/tests/${encodeURIComponent(test.id)}`);
  assert.equal(
    report.cleanupComplete,
    true,
    "Acceptance cleanup is not confirmed.",
  );
  for (const detail of report.runs) {
    assert.equal(detail.cleanupComplete, true);
    assert(
      detail.sessions.every((s) => s.closed) &&
        detail.resources.every((r) => r.state === "complete"),
    );
    reports.push({ testId: test.id, runId: detail.run.id });
  }
}
assert(
  reports.length || setupRejected,
  "The test has no retained run evidence.",
);
async function costs() {
  const result = [];
  for (const report of reports) {
    const cost = await account(
      `/runs/${encodeURIComponent(report.runId)}/cost`,
    );
    assert.equal(cost.meteringUnknown, false);
    assert(
      Number.isSafeInteger(cost.totalEstimatedMicros) &&
        cost.totalEstimatedMicros >= 0,
    );
    if (cost.prepaid)
      assert(cost.prepaid.settledAt, "Prepaid usage is not settled.");
    result.push({
      runId: report.runId,
      estimatedMicros: cost.totalEstimatedMicros,
      chargedMicros: cost.prepaid?.chargedMicros,
      settledAt: cost.prepaid?.settledAt,
    });
  }
  return result;
}
async function noWorkers() {
  const machines = await get(
    `https://api.machines.dev/v1/apps/${process.env.FLY_APP}/machines`,
    process.env.FLY_API_TOKEN,
  );
  assert(
    Array.isArray(machines) &&
      machines.every((machine) => {
        const owner = machine.config?.metadata?.lux_run;
        return (
          (!owner && machine.config?.metadata?.lux_service === "discord") ||
          (owner && !reports.some((report) => report.runId === owner))
        );
      }),
    "A release worker remains, or machine ownership is unknown. Verify cleanup before recovery.",
  );
}
await noWorkers();
const first = await costs();
await setTimeout(35000);
await setTimeout(35000);
await noWorkers();
assert.deepEqual(await costs(), first, "Usage changed after cleanup.");
const current = await vercel("/v4/aliases/luxagent.dev");
assert.equal(
  current.deploymentId,
  alias.deploymentId,
  "Production changed during the audit.",
);
const audit = {
  owner: release.owner,
  sha: release.sha,
  mainSha: release.mainSha,
  tree: release.tree,
  integrationRunId: release.integrationRunId,
  auditRunId: process.env.GITHUB_RUN_ID,
  passed: false,
  cleanupComplete: true,
  usageStable: true,
  deploymentId: deployment.id,
  deployedSourceSha: deployment.meta.luxSourceSha,
  deployedMainSha: deployment.meta.luxMainSha,
  runs: reports,
  costs: first,
  ...(setupRejected ? { setupRejected: true } : {}),
  completedAt: new Date().toISOString(),
};
await writeFile(
  "release-cleanup-audit.json",
  JSON.stringify(audit, null, 2) + "\n",
);
console.log(
  "Live source, cleanup, and stable usage are confirmed. This audit does not claim original acceptance passed.",
);
