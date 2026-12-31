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
import { docsCommands } from "../scripts/ci-docs.mjs";
import { automationTests, pageSelector } from "../scripts/ci-pages.mjs";
import { ciCommands } from "../scripts/mini-backup.mjs";

test("only affected page checks run", async () => {
  const select = await pageSelector();
  assert.deepEqual(select(["README.md"]), []);
  for (const path of [
    "test/review-browser.ts",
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
  assert.deepEqual(select(["test/ui-audit.ts"]), [
    "ci:review",
    "ci:repository",
  ]);
  for (const path of [
    "test/repository-finding-browser.ts",
    "test/docs-pictures.ts",
    "app/demo/demo-seed.ts",
    "docs/public/pictures/finding-dark.webp",
    "test/connect-repository-browser.ts",
    "test/credits-first-browser.ts",
    "test/repository-investigation.test.ts",
    "test/enterprise-service-accounts.ts",
    "test/enterprise-directory.ts",
    "test/enterprise-fixture.ts",
    "scripts/ci-repository.mjs",
    "scripts/build-native-browser.mjs",
    "test/offline-openai.ts",
  ])
    assert.deepEqual(select([path]), ["ci:repository"], path);
  for (const path of [
    "src/github-source.ts",
    "src/automation-grants.ts",
    "test/local-server.ts",
    "web/main.tsx",
    "web/style.css",
    "web/workspace.css",
    "web/finding-marks.css",
    "web/dialog/dialog.css",
    "web/index.html",
    "bun.lock",
    "bunfig.toml",
  ])
    assert.deepEqual(
      select([path]),
      ["ci:review", "ci:traces", "ci:repository"],
      path,
    );
});

test("the docs are built when they change, and only tested when what they read does", async () => {
  const select = await pageSelector();
  for (const path of [
    "docs/content/index.mdx",
    "docs/app/docs.css",
    "docs/bun.lock",
    "scripts/ci-docs.mjs",
    ".github/workflows/check.yml",
  ]) {
    const commands = docsCommands([path]).map((command) => command.join(" "));
    assert.equal(commands.length, 5, path);
    assert.ok(commands.includes("bun run --cwd docs build"));
  }
  assert.deepEqual(select(["docs/app/docs.css", "docs/lib/search.ts"]), []);
  for (const path of [
    "src/customer-inputs.ts",
    "web/main.tsx",
    "web/style.css",
    "app/homepage/fonts/deleted.woff2",
    "scripts/docs-api.ts",
    "test/docs-site.test.ts",
  ])
    assert.deepEqual(
      docsCommands([path]),
      [["node", "--test", "test/docs-site.test.ts"]],
      path,
    );
  for (const path of ["README.md", "app/page.tsx", "test/ci-plan.test.ts"])
    assert.deepEqual(docsCommands([path]), [], path);
});

test("GitHub and backup check deleted CSS and propagate page failures", (t) => {
  const { jobs } = parse(readFileSync(".github/workflows/check.yml", "utf8"));
  assert.equal(jobs.pages.needs, undefined);
  assert.equal(jobs.validation.needs, undefined);
  const steps = jobs.pages.steps;
  const selector = steps.find((step: { id: string }) => step.id === "pages");
  const plan = selector.run;
  assert.equal(selector.if, undefined);
  assert.equal(jobs.pages["continue-on-error"], undefined);
  for (const step of steps.slice(0, -1))
    assert.equal(step["continue-on-error"], undefined);
  assert.equal(
    jobs.pages.if,
    "github.event_name == 'pull_request' && github.base_ref == 'dev'",
  );
  assert.equal(steps[0].with["fetch-depth"], 2);
  const run = steps.find((step: { run?: string }) =>
    step.run?.includes("$CHECKS"),
  );
  assert.equal(run.run, "bun run --parallel --no-exit-on-error $CHECKS");
  assert.deepEqual(
    steps
      .slice(3, -3)
      .map((step: { uses?: string; run?: string; if?: string }) => {
        assert.equal(step.if, "steps.pages.outputs.checks != ''");
        return step.uses ?? step.run;
      }),
    ["./.github/actions/browser-tools", "bun scripts/build-web.mjs", run.run],
  );
  assert.equal(steps[3].with.mode, "pages");
  // A failed page check must not hide the docs, and the docs have no condition
  // on the pages that were chosen.
  const docs = steps.at(-3);
  assert.equal(
    docs.if,
    "${{ !cancelled() && steps.pages.outcome == 'success' }}",
  );
  assert.equal(
    docs.run,
    'node scripts/ci-docs.mjs --base "$(git rev-parse HEAD^1)"',
  );
  const queue = parse(
    readFileSync(".github/workflows/queue-integration.yml", "utf8"),
  );
  const checks = queue.jobs.checks.steps;
  assert.equal(
    checks.find(
      (step: { uses?: string }) =>
        step.uses === "./.github/actions/browser-tools",
    ).with.mode,
    "${{ matrix.shard == 1 && 'checks' || 'pages' }}",
  );
  assert.doesNotMatch(JSON.stringify(checks), /install-deps/);
  assert.equal(run.env.CHECKS, "${{ steps.pages.outputs.checks }}");
  const cwd = mkdtempSync(join(tmpdir(), "lux-pages-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "dev");
  git("config", "user.name", "test");
  git("config", "user.email", "test@example.org");
  for (const dir of ["test", "web", "scripts"]) mkdirSync(join(cwd, dir));
  for (const file of [
    "web/main.tsx",
    "test/traces-browser.ts",
    "test/trace-preview.tsx",
    "test/review-browser.ts",
    "test/repository-finding-browser.ts",
    "test/docs-pictures.ts",
    "test/connect-repository-browser.ts",
    "test/credits-first-browser.ts",
    "test/repository-investigation.test.ts",
    ...automationTests,
    "web/style.css",
    "scripts/build-web.mjs",
    "scripts/ci-browser-tools.sh",
  ])
    writeFileSync(join(cwd, file), "");
  writeFileSync(
    join(cwd, "scripts/ci-docs.mjs"),
    'import { writeFileSync } from "node:fs"; writeFileSync("docs-ran", process.argv.slice(2).join(" "));',
  );
  writeFileSync(
    join(cwd, "package.json"),
    JSON.stringify({
      scripts: {
        "ci:review": "exit 1",
        "ci:traces": "touch traces-ran",
        "ci:repository": "touch repository-ran",
      },
    }),
  );
  const commit = () => git("commit", "-qm", "fixture");
  git("add", ".");
  commit();
  const base = git("rev-parse", "HEAD");
  git("switch", "-qc", "docs");
  writeFileSync(join(cwd, "README.md"), "docs");
  git("add", "README.md");
  commit();
  git("switch", "-q", "dev");
  git("rm", "web/style.css");
  commit();
  // Only dev removed the CSS. The event base is outside a depth-two checkout.
  git("merge", "-q", "--no-edit", "docs");
  const checkout = join(cwd, "checkout");
  git("clone", "-q", "--no-local", "--depth=2", cwd, checkout);
  const githubOutput = join(cwd, "github-output");
  assert.equal(git("-C", checkout, "rev-list", "--count", "HEAD"), "3");
  execFileSync(
    "bash",
    [
      "-ec",
      plan.replace(
        "scripts/ci-pages.mjs",
        JSON.stringify(resolve("scripts/ci-pages.mjs")),
      ),
    ],
    {
      cwd: checkout,
      env: { ...process.env, CI_BASE_SHA: base, GITHUB_OUTPUT: githubOutput },
    },
  );
  assert.equal(readFileSync(githubOutput, "utf8"), "checks=\n");
  const command = ciCommands(process.cwd(), base).at(-1);
  assert.deepEqual(command, ["node", ["scripts/ci-pages.mjs", "--base", base]]);
  const args = [resolve("scripts/ci-pages.mjs"), "--base", base];
  const output = join(cwd, "output");
  execFileSync("node", [...args, "--plan"], {
    cwd,
    env: { ...process.env, GITHUB_OUTPUT: output },
  });
  assert.equal(
    readFileSync(output, "utf8"),
    "checks=ci:review ci:traces ci:repository\n",
  );
  const result = spawnSync("node", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /ci:review/);
  assert.equal(readFileSync(join(cwd, "docs-ran"), "utf8"), `--base ${base}`);
  assert.equal(readFileSync(join(cwd, "traces-ran"), "utf8"), "");
  assert.equal(readFileSync(join(cwd, "repository-ran"), "utf8"), "");
});

test("the required check accepts only the expected results for each target", (t) => {
  const { jobs } = parse(readFileSync(".github/workflows/check.yml", "utf8"));
  const gate = jobs.test;
  assert.deepEqual(gate.needs, ["validation", "pages", "receipt"]);
  assert.equal(gate.if, "always()");
  assert.equal(gate.name, undefined);
  assert.equal(gate["continue-on-error"], undefined);
  assert.equal(gate.steps.length, 1);
  const [step] = gate.steps;
  assert.equal(step.if, undefined);
  assert.equal(step["continue-on-error"], undefined);
  assert.deepEqual(step.env, {
    VALIDATION: "${{ needs.validation.result }}",
    PAGES: "${{ needs.pages.result }}",
    RECEIPT: "${{ needs.receipt.result }}",
    EVENT: "${{ github.event_name }}",
    BASE: "${{ github.base_ref }}",
    REF: "${{ github.ref }}",
  });
  const cwd = mkdtempSync(join(tmpdir(), "lux-gate-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const results = ["success", "failure", "skipped", "cancelled"];
  for (const [EVENT, BASE, REF, expected] of [
    ["pull_request", "dev", "refs/pull/1/merge", "success success skipped"],
    ["pull_request", "main", "refs/pull/1/merge", "success skipped skipped"],
    ["push", "", "refs/heads/main", "skipped skipped success"],
    ["push", "", "refs/heads/dev", ""],
    ["workflow_dispatch", "", "refs/heads/main", ""],
  ] as const) {
    const cases = [];
    for (const validation of results)
      for (const pages of results)
        for (const receipt of results)
          cases.push([validation, pages, receipt].join(" "));
    const accepted = execFileSync(
      "bash",
      [
        "-c",
        `while read -r VALIDATION PAGES RECEIPT; do
          (set -e; ${step.run})
          case $? in
            0) echo "$VALIDATION $PAGES $RECEIPT" ;;
            1) ;;
            *) exit 2 ;;
          esac
        done
        exit 0`,
      ],
      {
        cwd,
        env: { NODE_ENV: "test", EVENT, BASE, REF },
        input: cases.join("\n") + "\n",
        encoding: "utf8",
      },
    );
    assert.equal(accepted.trim(), expected, [EVENT, BASE, REF].join(" "));
  }
});
