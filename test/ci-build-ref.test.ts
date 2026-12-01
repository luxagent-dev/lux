// Failures: a development branch gains production build access accidentally,
// or a diagnostic branch tests a different source than its workflow definition.
import test from "node:test";
import assert from "node:assert/strict";
import { assertBuildRef } from "../scripts/ci-build-ref.mjs";
test("diagnostic builds require an explicitly selected exact workflow checkout", () => {
  const main = { GITHUB_REF: "refs/heads/main" };
  assertBuildRef(main);
  assert.throws(() => assertBuildRef({ GITHUB_REF: "refs/heads/dev" }));
  const diagnostic = {
    LUX_CI_DIAGNOSTIC: "true",
    GITHUB_REF: "refs/heads/ci/diagnostic/release",
    CANDIDATE: "a".repeat(40),
    GITHUB_SHA: "a".repeat(40),
    GITHUB_EVENT_NAME: "workflow_dispatch",
  };
  assertBuildRef(diagnostic);
  for (const change of [
    { GITHUB_REF: "refs/heads/dev" },
    { CANDIDATE: "b".repeat(40) },
    { GITHUB_EVENT_NAME: "push" },
  ])
    assert.throws(() => assertBuildRef({ ...diagnostic, ...change }));
});
