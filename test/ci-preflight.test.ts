// Failure cases: changed shared code skips checks; docs start unnecessary work;
// release completion does not wake the controller; collection ignores policy.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parse } from "yaml";
import { preflight } from "../scripts/ci-preflight.mjs";

test("preflight selects checks from the changed files", () => {
  for (const path of [
    "web/reviews.tsx",
    "src/reviews.ts",
    "src/review-description.ts",
    "web/ui.tsx",
    "app/page.tsx",
    "test/review-browser.ts",
  ])
    assert.equal(preflight([path]).ui, true, path);
  for (const path of [
    "src/costs.ts",
    "src/postgres.ts",
    "migrations/001_init.sql",
    "test/continuation.test.ts",
  ])
    assert.equal(preflight([path]).database, true, path);
  for (const path of [
    "package-lock.json",
    "scripts/ci-preflight.mjs",
    "scripts/local.ts",
    "scripts/migrate.ts",
    "scripts/build-web.mjs",
    ".github/workflows/check.yml",
  ])
    assert.deepEqual(preflight([path]), { ui: true, database: true }, path);
  assert.deepEqual(preflight(["README.md"]), { ui: false, database: false });
});

test("release collection and controller use the shared release policy", async () => {
  const policy = JSON.parse(await readFile("queue-policy.json", "utf8"));
  assert.equal(policy.releaseCollectionSeconds, 60);
  const release = parse(
    await readFile(".github/workflows/queue-release.yml", "utf8"),
  );
  const command = release.jobs.collect.steps.find((step: any) => step.run)?.run;
  assert.match(command, /releaseCollectionSeconds/);
  assert.doesNotMatch(command, /300000/);
  const controller = parse(
    await readFile(".github/workflows/queue.yml", "utf8"),
  );
  assert(
    controller.on.workflow_run.workflows.includes("Queued production release"),
  );
});
