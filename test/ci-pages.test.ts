// Unrelated edits must not start browsers. Deleted inputs and failed suites
// must not disappear from either the GitHub plan or the backup check.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { parse } from "yaml";
import { pageSelector } from "../scripts/ci-pages.mjs";
import { ciCommands } from "../scripts/mini-backup.mjs";

test("only affected page checks run", async () => {
  const select = await pageSelector();
  assert.deepEqual(select(["README.md"]), []);
  for (const path of [
    "test/review-browser.ts",
    "test/ui-audit.ts",
    "test/fixtures/ui-media/review.png",
    "ui-policy.json",
    "test/review-tooltip-interactions.json",
  ])
    assert.deepEqual(select([path]), ["ci:review"], path);
  for (const path of [
    "test/traces-browser.ts",
    "test/trace-preview.tsx",
    "test/target.ts",
  ])
    assert.deepEqual(select([path]), ["ci:traces"], path);
  for (const path of [
    "test/local-server.ts",
    "web/main.tsx",
    "web/style.css",
    "web/workspace.css",
    "web/index.html",
    "bun.lock",
  ])
    assert.deepEqual(select([path]), ["ci:review", "ci:traces"], path);
});

test("GitHub and backup check deleted CSS and propagate page failures", (t) => {
  const { jobs } = parse(readFileSync(".github/workflows/check.yml", "utf8"));
  assert.equal(jobs.pages.needs, undefined);
  assert.equal(jobs.test.needs, "route");
  const steps = jobs.pages.steps;
  assert.equal(
    steps.find((step: { id: string }) => step.id === "pages").run,
    'node scripts/ci-pages.mjs --base "$CI_BASE_SHA" --plan',
  );
  const run = steps.find((step: { run?: string }) =>
    step.run?.includes("$CHECKS"),
  );
  assert.equal(run.run, "bun run --parallel --no-exit-on-error $CHECKS");
  assert.equal(run["continue-on-error"], undefined);
  const cwd = mkdtempSync(join(tmpdir(), "lux-pages-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("init", "-q");
  for (const dir of ["test", "web", "scripts"]) mkdirSync(join(cwd, dir));
  for (const file of [
    "web/main.tsx",
    "test/traces-browser.ts",
    "test/trace-preview.tsx",
    "test/review-browser.ts",
    "web/style.css",
    "scripts/build-web.mjs",
    "scripts/ci-browser-tools.sh",
  ])
    writeFileSync(join(cwd, file), "");
  writeFileSync(
    join(cwd, "package.json"),
    JSON.stringify({
      scripts: { "ci:review": "exit 1", "ci:traces": "touch traces-ran" },
    }),
  );
  const commit = () =>
    git(
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.org",
      "commit",
      "-qm",
      "fixture",
    );
  git("add", ".");
  commit();
  const base = git("rev-parse", "HEAD");
  git("rm", "web/style.css");
  commit();
  const command = ciCommands(process.cwd(), base).at(-1);
  assert.deepEqual(command, ["node", ["scripts/ci-pages.mjs", "--base", base]]);
  const args = [resolve("scripts/ci-pages.mjs"), "--base", base];
  const output = join(cwd, "output");
  execFileSync("node", [...args, "--plan"], {
    cwd,
    env: { ...process.env, GITHUB_OUTPUT: output },
  });
  assert.equal(readFileSync(output, "utf8"), "checks=ci:review ci:traces\n");
  const result = spawnSync("node", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /ci:review/);
  assert.equal(readFileSync(join(cwd, "traces-ran"), "utf8"), "");
});
