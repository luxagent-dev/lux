import assert from "node:assert/strict";
// Diagnostic runs never qualify as completed main integrations in queue-github,
// artifact restoration, or migration OIDC. Environment policy still controls
// access to build credentials and permits only main unless explicitly configured.
/** @param {Record<string, string | undefined>} environment */
export function assertBuildRef(environment = process.env) {
  if (environment.LUX_CI_DIAGNOSTIC === "true") {
    assert.equal(environment.GITHUB_EVENT_NAME, "workflow_dispatch");
    assert.match(
      environment.GITHUB_REF || "",
      /^refs\/heads\/ci\/diagnostic\/[a-z0-9-]+$/,
    );
    assert.match(environment.CANDIDATE || "", /^[a-f0-9]{40}$/);
    assert.equal(environment.CANDIDATE, environment.GITHUB_SHA);
  } else assert.equal(environment.GITHUB_REF, "refs/heads/main");
}
