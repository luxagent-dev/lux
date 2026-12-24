import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { externalCheckResults } from "./ci-required-checks.mjs";
import { productionBuildIdentity } from "./ci-production-build.mjs";
import { repository } from "../src/repository.ts";

export function mergedSecurityHead(pulls, mergeSha) {
  assert.match(mergeSha, /^[a-f0-9]{40}$/);
  const merged = pulls.filter(
    (pull) =>
      pull.merge_commit_sha === mergeSha &&
      pull.merged_at &&
      pull.base.ref === "dev" &&
      pull.base.repo.full_name === repository,
  );
  assert.equal(
    merged.length,
    1,
    "No unique merged dev security review exists.",
  );
  assert.match(merged[0].head.sha, /^[a-f0-9]{40}$/);
  return merged[0].head.sha;
}

// A release can start seconds after its merge, before the scan of that commit
// ends. Wait up to two minutes. An unfinished scan is returned as it is, and
// reviewedSecurity refuses it.
export async function finishedChecks(read, wait = () => sleep(10000)) {
  for (let waits = 0; ; waits++) {
    const checks = read();
    assert(checks.total_count <= 100, "Source security results are truncated.");
    const running = checks.check_runs.some(
      (check) => check.app?.id === 46505 && check.status !== "completed",
    );
    if (!running || waits === 12) return checks;
    await wait();
  }
}

/** @param {{sha: string, statuses: Array<{context: string, state: string}>}} status */
export function reviewedSecurity(
  rules,
  checks,
  sourceSha,
  status = { sha: sourceSha, statuses: [] },
) {
  assert.equal(
    status.sha,
    sourceSha,
    "Commit statuses belong to another source.",
  );
  assert(
    rules.some(
      (rule) =>
        rule.type === "required_status_checks" &&
        rule.parameters.required_status_checks.some(
          (check) => check.integration_id === 46505,
        ),
    ),
    "The required GitGuardian policy is missing.",
  );
  const results = externalCheckResults(
    rules,
    checks
      .filter((check) => check.head_sha === sourceSha)
      .sort((a, b) => b.id - a.id),
    status.statuses,
  );
  assert(
    results.length && results.every((check) => check.state === "passed"),
    "Required source security checks have not passed.",
  );
  return results;
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  // The raw form also returns files too large for the encoded one.
  const api = (path, accept = "application/vnd.github+json") =>
    JSON.parse(
      execFileSync(
        "gh",
        ["api", "-H", `Accept: ${accept}`, `repos/${repository}/${path}`],
        { encoding: "utf8", timeout: 15000, maxBuffer: 64 * 1024 * 1024 },
      ),
    );
  const identity = productionBuildIdentity();
  const state = api(
    "contents/state.json?ref=lux-queue-state",
    "application/vnd.github.raw+json",
  );
  const entry =
    state.entries.find((entry) => entry.candidate?.sha === identity.sha) ||
    (process.env.VALIDATE_MAIN === "true"
      ? [...state.entries]
          .reverse()
          .find(
            (entry) => entry.candidate?.tree === identity.tree && entry.devSha,
          )
      : undefined);
  assert(
    entry || process.env.LUX_CI_DIAGNOSTIC === "true",
    "No admitted security source exists for this candidate.",
  );
  const pinnedSha = entry ? entry.devSha || entry.head : identity.sha;
  let reviewedSha = pinnedSha;
  const source = api(`git/commits/${reviewedSha}`);
  assert.equal(
    source.tree.sha,
    identity.tree,
    "The checked integration differs from the security-reviewed source.",
  );
  const sourceChecks = () =>
    finishedChecks(() => api(`commits/${reviewedSha}/check-runs?per_page=100`));
  let checks = await sourceChecks();
  if (
    entry?.devSha &&
    !checks.check_runs.some((check) => check.app?.id === 46505)
  ) {
    const pulls = api(`commits/${pinnedSha}/pulls?per_page=100`);
    assert(pulls.length < 100, "Merged security reviews are truncated.");
    reviewedSha = mergedSecurityHead(pulls, pinnedSha);
    assert.equal(
      api(`git/commits/${reviewedSha}`).tree.sha,
      identity.tree,
      "The merged security review differs from the candidate tree.",
    );
    checks = await sourceChecks();
  }
  const results = reviewedSecurity(
    api("rules/branches/dev"),
    checks.check_runs,
    reviewedSha,
    api(`commits/${reviewedSha}/status`),
  );
  await mkdir("test-results", { recursive: true });
  await writeFile(
    "test-results/ci-security.json",
    JSON.stringify(
      {
        sourceSha: identity.sha,
        tree: identity.tree,
        pinnedSha,
        reviewedSha,
        checks: results,
        passed: true,
      },
      null,
      2,
    ) + "\n",
  );
}
