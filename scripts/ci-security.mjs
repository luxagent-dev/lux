import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { externalCheckResults } from "./ci-required-checks.mjs";
import { productionBuildIdentity } from "./ci-production-build.mjs";

export function reviewedSecurity(rules, checks, sourceSha) {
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
  const api = (path) =>
    JSON.parse(
      execFileSync("gh", ["api", `repos/gholtzap/lux/${path}`], {
        encoding: "utf8",
        timeout: 15000,
      }),
    );
  const identity = productionBuildIdentity();
  const file = api("contents/state.json?ref=lux-queue-state");
  const state = JSON.parse(Buffer.from(file.content, "base64").toString());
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
  const reviewedSha = entry ? entry.devSha || entry.head : identity.sha;
  const source = api(`git/commits/${reviewedSha}`);
  assert.equal(
    source.tree.sha,
    identity.tree,
    "The checked integration differs from the security-reviewed source.",
  );
  const checks = api(`commits/${reviewedSha}/check-runs?per_page=100`);
  assert(checks.total_count <= 100, "Source security results are truncated.");
  const results = reviewedSecurity(
    api("rules/branches/dev"),
    checks.check_runs,
    reviewedSha,
  );
  await mkdir("test-results", { recursive: true });
  await writeFile(
    "test-results/ci-security.json",
    JSON.stringify(
      {
        sourceSha: identity.sha,
        tree: identity.tree,
        reviewedSha,
        checks: results,
        passed: true,
      },
      null,
      2,
    ) + "\n",
  );
}
