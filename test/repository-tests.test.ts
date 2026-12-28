// Running a repository's own tests, up to the sandbox. Real PostgreSQL, run
// lifecycle, saving and publishing; the model provider and GitHub are stand-ins.
// test/repository-test-sandbox.ts covers the runner itself.
//
// Failures: tests run for a project that didn't turn them on, or with a provider
// whose sandbox can't separate them; a run gets a secret; a crash or another
// run's result counts as a reproduced bug; the bug and the fix are mixed up; a
// finding keeps no reason when nothing was tested; an answer that contradicts
// the test is saved; a fix without a reproduced bug starts, or one that changes
// the test or its setup is published; output breaks out of its block or shows a
// secret; an install gets packages from elsewhere.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { S3Client } from "@aws-sdk/client-s3";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import type { Finding, Run } from "../src/domain.ts";
import type { GithubRequest } from "../src/github-deployments.ts";
import { prepareNativeFix } from "../src/native-execution.ts";
import { PostgresStore } from "../src/postgres.ts";
import { AgentsAPI } from "../src/provider.ts";
import { prepareRepair } from "../src/repair.ts";
import { publishRepair } from "../src/repair-github.ts";
import { repairSettingsSchema } from "../src/repair-plan.ts";
import {
  controlsTests,
  failedForReason,
  failureMarker,
  fixPathProblem,
  lockfileProblem,
  safeNpmrcFlags,
  safeOutput,
  safePnpmWorkspace,
  testPathProblem,
} from "../src/repository-test-rules.ts";
import {
  repositoryTestsStatus,
  saveRepositoryTests,
} from "../src/repository-tests.ts";
import { fixTestResult, reproductionResult } from "../src/test-result-copy.ts";
import { reconcileVanillaRun } from "../src/vanilla.ts";

const TITLE = "The total leaves out `items[0]`";
const marker = failureMarker(TITLE);

test("what counts as the reported bug", () => {
  assert.equal(marker, "Lux finding: The total leaves out items 0");
  for (const output of [
    `AssertionError [ERR_ASSERTION]: ${marker}\n2 !== 7`,
    `FAIL a.test.ts\nAssertionError: ${marker}: expected 2 to be 7`,
    `Expected value to strictly be equal to:\n  7\nMessage:\n  ${marker}`,
    `AssertionError {\n  code: 'ERR_ASSERTION',\n  message: '${marker}'`,
  ])
    assert.equal(failedForReason(output, marker), true, output);
  for (const output of [
    "AssertionError: something else",
    `TypeError: x is not a function\n> 7 | assert.equal(a, b, "${marker}")`,
    `not ok 1 - ${marker}`,
    "",
  ])
    assert.equal(failedForReason(output, marker), false, output);
});

test("what a fix may change", () => {
  for (const path of [
    "package.json",
    "packages/web/package-lock.json",
    "pnpm-workspace.yaml",
    "src/vite.config.ts",
    "src/.env",
    "src/__mocks__/api.ts",
    "src/test/helpers.ts",
    "src/setupTests.ts",
    "src/test-setup.ts",
    "src/total.test.ts",
    "src/__snapshots__/total.snap",
    "src/jest.setup.js",
    "tsconfig.json",
    "src/.mocharc.js",
    "src/node_modules/x/index.js",
  ])
    assert(controlsTests(path), path);
  for (const path of [
    "src/total.ts",
    "src/latest.ts",
    "src/contest/entry.ts",
    "src/blocks.ts",
    "src/app/[id]/page.tsx",
  ])
    assert.equal(fixPathProblem(path, ["src"]), undefined, path);
  assert.match(fixPathProblem("lib/a.ts", ["src"])!, /outside/);
  assert.match(fixPathProblem("src/../a.ts", ["src"])!, /not a source file/);
  assert.equal(testPathProblem("src/total.test.ts"), undefined);
  assert.equal(testPathProblem("test/total.js"), undefined);
  for (const path of [
    "src/total.ts",
    "../a.test.ts",
    "test/a.sh",
    ".x/a.test.ts",
  ])
    assert(testPathProblem(path), path);
});

test("where packages may come from", () => {
  const npm = (entry: Record<string, unknown>) =>
    lockfileProblem(
      "package-lock.json",
      JSON.stringify({ packages: { "": {}, "node_modules/x": entry } }),
    );
  assert.equal(
    npm({
      version: "1.0.0",
      resolved: "https://registry.npmjs.org/x/-/x-1.0.0.tgz",
    }),
    undefined,
  );
  assert.equal(npm({ resolved: "packages/x", link: true }), undefined);
  for (const resolved of [
    "git+ssh://git@github.com/x/x.git#abc",
    "https://registry.npmjs.org.example.com/x.tgz",
    "http://registry.npmjs.org/x.tgz",
    "file:../x.tgz",
  ])
    assert.match(npm({ version: "1.0.0", resolved })!, /outside the npm/);
  assert.match(
    lockfileProblem(
      "package-lock.json",
      JSON.stringify({ dependencies: { x: { version: "github:x/x#abc" } } }),
    )!,
    /outside the npm/,
  );
  const pnpm = (entry: string) =>
    lockfileProblem(
      "pnpm-lock.yaml",
      `lockfileVersion: '9.0'\npackages:\n${entry}`,
    );
  assert.equal(
    pnpm(
      "  '@a/b@1.0.0':\n    resolution: {integrity: sha512-x}\n    deprecated: see https://github.com/a/b\n  is-odd@3.0.1(react@19.0.0):\n    resolution: {integrity: sha512-y}\n",
    ),
    undefined,
  );
  for (const entry of [
    "  x@https://codeload.github.com/x/x/tar.gz/abc:\n    resolution: {tarball: https://codeload.github.com/x/x/tar.gz/abc}\n",
    "  x@1.0.0:\n    resolution: {integrity: sha512-x, tarball: https://example.com/x.tgz}\n",
    "  x@1.0.0:\n    resolution: {type: git, repo: https://github.com/x/x, commit: abc}\n",
  ])
    assert.match(pnpm(entry)!, /outside the npm/);
  assert.match(lockfileProblem("package-lock.json", "{")!, /couldn't read/);

  assert.deepEqual(
    safeNpmrcFlags(
      "ignore-scripts=false\nregistry=http://x/\nlegacy-peer-deps = true\ngit=./evil\nlegacy-peer-deps=true --ignore-scripts=false",
      "npm",
    ),
    ["--legacy-peer-deps=true"],
  );
  assert.deepEqual(
    JSON.parse(
      safePnpmWorkspace(
        "packages: ['a/*']\nignoreScripts: false\npnpmfile: evil.cjs\nconfigDependencies: {x: 1}\nregistries: {default: http://x/}\noverrides: {a: 1.0.0}",
      ),
    ),
    { packages: ["a/*"], overrides: { a: "1.0.0" } },
  );
});

test("what repository code prints is safe to show", () => {
  assert.equal(
    safeOutput(
      "\u001b[31mred\u001b[0m\u0007 a\u202eb \u001b]8;;http://x\u0007link",
    ),
    "red ab link",
  );
  // Made up, and put together here so secret scanners don't report this file.
  const letters = "abcdefghijklmnop0123456789";
  const part = (value: object) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const password = "hunter2".repeat(2);
  const secrets = [
    `ghp_${letters}`,
    `npm_${letters}`,
    `AKIA${letters.slice(0, 16).toUpperCase()}`,
    [part({ alg: "HS256" }), part({ sub: "1" }), part({ made: "up" })].join(
      ".",
    ),
    password,
  ];
  const key = (edge: string) => `-----${edge} RSA PRIVATE KEY-----`;
  const shown = safeOutput(
    [
      ...secrets.slice(0, 4),
      `DB_PASSWORD="${password}"`,
      `postgres://admin:${password}@db/x`,
      `Authorization: Bearer ${password}`,
      key("BEGIN"),
      "abc",
      key("END"),
    ].join("\n"),
  );
  for (const secret of [...secrets, "PRIVATE KEY"])
    assert(!shown.includes(secret), shown);
  const long = safeOutput("a".repeat(9000) + "end");
  assert(long.length <= 8000 && long.endsWith("end") && long.includes("\n…\n"));
});

const REPOSITORY = "acme/shop";
const COMMIT = "a".repeat(40);
const FIXED = "b".repeat(40);
const saved = {
  path: "test/total.test.js",
  directory: ".",
  runner: "node" as const,
  content: `assert.equal(total([5, 2]), 7, ${JSON.stringify(marker)});`,
};
const failing = `AssertionError [ERR_ASSERTION]: ${marker}\n2 !== 7`;

// A finished session with the given answer and output files.
class FinishedAPI extends AgentsAPI {
  request?: ReturnType<AgentsAPI["vanillaRequest"]>;
  input = "";
  answer: unknown;
  files: (run: string) => Record<string, unknown>;
  constructor(answer: unknown, files: FinishedAPI["files"]) {
    super("synthetic-tests");
    this.answer = answer;
    this.files = files;
  }
  view(status: string) {
    return {
      id: "sesn_tests",
      status,
      usage: {
        input_tokens: 1000,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens: 100,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: 1100,
      },
    } as Awaited<ReturnType<AgentsAPI["createVanilla"]>>;
  }
  runId = "";
  override async createVanilla(
    ...args: Parameters<AgentsAPI["createVanilla"]>
  ) {
    this.input = args[0];
    this.runId = args[1];
    this.request = this.vanillaRequest(...args);
    return { ...this.view("in_progress"), id: `sesn_${randomUUID()}` };
  }
  override async retrieve() {
    return this.view("idle");
  }
  override async latestTurn() {
    return {
      ...this.view("completed"),
      id: "turn",
      error: null,
      finalAnswer: JSON.stringify(this.answer),
    } as unknown as Awaited<ReturnType<AgentsAPI["latestTurn"]>>;
  }
  override async listArtifacts(sessionId: string) {
    return {
      data: Object.entries(this.files(this.runId)).map(([name, content]) => ({
        id: name,
        session_id: sessionId,
        turn_id: "turn",
        path: `/workspace/outputs/${name}`,
        size_bytes: JSON.stringify(content).length,
      })),
      has_more: false,
    } as unknown as Awaited<ReturnType<AgentsAPI["listArtifacts"]>>;
  }
  override async artifactFile(_session: string, _turn: string, path: string) {
    return Buffer.from(
      JSON.stringify(this.files(this.runId)[path.split("/").at(-1)!]),
    );
  }
  override async listItems() {
    return { data: [], has_more: false };
  }
  override async listTurns() {
    return { data: [], has_more: false };
  }
  override async listDiagnostics() {
    return { data: [], has_more: false };
  }
  override async delete() {}
}

test(
  "a test shows the bug, and then whether a fix works",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_/);
    const schema = `tests_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString: url.href });
    await admin.query(`CREATE SCHEMA ${schema}`);
    url.searchParams.set("options", `-c search_path=${schema}`);
    Object.assign(process.env, {
      DATABASE_URL: url.href,
      LUX_CSRF_SECRET: "synthetic-tests-secret",
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      APP_ORIGIN: "https://lux.test",
      S3_BUCKET: "fixture",
      AWS_REGION: "us-east-1",
    });
    delete process.env.LUX_REPOSITORY_TEST_PROVIDERS;
    const pool = new Pool({ connectionString: url.href });
    const transport = globalThis.fetch;
    t.mock.method(
      globalThis,
      "fetch",
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const { hostname } = new URL(new Request(input, init).url);
        if (hostname !== "github.com") return transport(input, init);
        const line = `${COMMIT} HEAD symref-target:refs/heads/main\n`;
        return new Response(
          (line.length + 4).toString(16).padStart(4, "0") + line + "0000",
        );
      },
    );
    t.after(async () => {
      delete process.env.LUX_REPOSITORY_TEST_PROVIDERS;
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    });
    t.mock.method(S3Client.prototype, "send", async () => ({}));
    await migrate(pool);
    const store = new PostgresStore(`tests:${randomUUID()}`, pool);
    const project = await store.insert("project", {
      ...projectSchema.parse({ origin: `https://github.com/${REPOSITORY}` }),
      repairSettings: repairSettingsSchema.parse({
        enabled: true,
        repository: REPOSITORY,
        installationId: 42,
      }),
    });
    const agent = await store.insert(
      "agent",
      agentSchema.parse({ projectId: project.id, mode: "vanilla" }),
    );
    const base = {
      agentId: agent.id,
      snapshot: { project, agent },
      execution: "openai_hosted" as const,
      phase: "explore" as const,
      actions: 0,
      cleanPasses: 0,
      discoveryVersion: 0,
      verifierSessionIds: [],
      deadline: Date.now() + 600000,
    };
    const source = await store.insert("run", { ...base, state: "completed" });
    const bug = (changes: Partial<Finding> = {}) =>
      store.insert("finding", {
        runId: source.id,
        projectId: project.id,
        status: "suspected",
        severity: "high",
        title: TITLE,
        expected: "The total has every item.",
        actual: "The first one is missing.",
        basis: "The name",
        surface: `https://github.com/${REPOSITORY}/blob/main/src/total.js`,
        steps: "Call total.",
        evidenceIds: [],
        fingerprint: randomUUID(),
        ...changes,
      });

    // The setting: off, only where it works, and only for a repository.
    const finding = await bug();
    const first = await repositoryTestsStatus(store, project.id);
    assert.deepEqual(
      [first.settings.enabled, first.available, first.reason],
      [false, false, "Not available with OpenAI models yet."],
    );
    await assert.rejects(
      saveRepositoryTests(store, project.id, { enabled: true }),
      /Not available with OpenAI/,
    );
    process.env.LUX_REPOSITORY_TEST_PROVIDERS = "anthropic, nonsense";
    assert.equal(
      (await repositoryTestsStatus(store, project.id)).available,
      false,
    );
    process.env.LUX_REPOSITORY_TEST_PROVIDERS = "anthropic, openai";
    assert.equal(
      (await prepareNativeFix(store, finding.id)).nativeCheck.repositoryTest,
      undefined,
    );
    const app = await store.insert(
      "project",
      projectSchema.parse({ origin: "https://shop.example" }),
    );
    await assert.rejects(
      saveRepositoryTests(store, app.id, { enabled: true }),
      /Only a project for a repository/,
    );
    const on = await saveRepositoryTests(store, project.id, { enabled: true });
    assert.deepEqual(on, { settings: { enabled: true }, available: true });

    const check = async (
      id: string,
      status: string,
      result: Readonly<Record<string, unknown>> | undefined,
      before?: (run: Run) => Promise<unknown>,
    ) => {
      const prepared = await prepareNativeFix(store, id);
      const run = await store.insert("run", {
        ...base,
        snapshot: prepared.snapshot,
        nativeCheck: prepared.nativeCheck,
        state: "queued",
      });
      await before?.(run);
      const api = new FinishedAPI(
        {
          status,
          expected: finding.expected,
          actual: "The loop starts at 1.",
          steps: "Call total.",
          evidence: "Line 3.",
          blockers: [],
        },
        (runId) =>
          result
            ? {
                "repository-test.json": {
                  version: 1,
                  runId,
                  commit: COMMIT,
                  ...result,
                },
              }
            : {},
      );
      for (let step = 0; step < 6; step++) {
        await reconcileVanillaRun(store, run.id, api);
        if (
          ["completed", "failed", "stopped", "blocked"].includes(
            (await store.get("run", run.id)).state,
          )
        )
          break;
      }
      return {
        api,
        run: await store.get("run", run.id),
        finding: await store.get("finding", id),
      };
    };

    // A result that proves nothing is explained, and never saved as the bug.
    for (const [result, reason] of [
      [undefined, /did not run a test/],
      [
        { status: "reproduced", test: saved, output: "TypeError: x" },
        /reason other than this bug/,
      ],
      [
        { status: "reproduced", test: saved, output: failing, runId: "other" },
        /another run/,
      ],
      [{ status: "reproduced", output: failing }, /test is missing/],
      [
        {
          status: "not_run",
          reason: "Installing the packages failed.\nE404 x",
        },
        /Installing/,
      ],
      [
        {
          status: "reproduced",
          test: { ...saved, path: "../x.test.js" },
          output: failing,
        },
        /couldn't read/,
      ],
    ] as const) {
      const other = await bug();
      const { finding: after } = await check(other.id, "still_failing", result);
      assert.equal(after.reproduction?.status, "not_run", String(reason));
      assert.match(after.reproduction?.reason ?? "", reason);
      assert.match(
        reproductionResult(after)!.text,
        /^Lux couldn't test this bug\. /,
      );
    }
    const passing = await check((await bug()).id, "fixed", {
      status: "not_reproduced",
      passes: true,
      reason: "The test passes, so it doesn't show this bug.",
      test: saved,
      output: "ok",
    });
    assert.equal(passing.finding.reproduction?.status, "not_reproduced");
    assert.equal(passing.run.fixResult?.status, "fixed");
    const contradicts = await check((await bug()).id, "fixed", {
      status: "reproduced",
      test: saved,
      output: failing,
    });
    assert.equal(contradicts.run.fixResult, undefined);
    assert.match(contradicts.run.error!, /doesn't match its test/);

    // Turned off while the run waited: it only reads.
    const waited = await check(
      (await bug()).id,
      "still_failing",
      undefined,
      () => saveRepositoryTests(store, project.id, { enabled: false }),
    );
    assert(!waited.api.input.includes("lux-tests"));
    assert.equal(waited.finding.reproduction, undefined);
    await saveRepositoryTests(store, project.id, { enabled: true });

    // The bug: one test, and a sandbox with the runner and no secret.
    await assert.rejects(
      prepareRepair(store, { findingId: finding.id }, async () => ({})),
      /No test has reproduced this bug yet/,
    );
    const shown = await check(finding.id, "still_failing", {
      status: "reproduced",
      test: saved,
      output: `\u001b[31m${failing}\u001b[0m\nDB_PASSWORD=hunter2hunter2`,
    });
    assert.equal(shown.run.fixResult?.status, "still_failing");
    const { reproduction, fixTest } = shown.finding;
    assert.deepEqual(reproduction?.test, saved);
    assert.equal(reproduction?.commit, COMMIT);
    assert.equal(reproduction?.output, `${failing}\nDB_PASSWORD=[redacted]`);
    assert.equal(fixTest, undefined, "Nothing was fixed yet");
    assert.equal(
      reproductionResult(shown.finding)!.text,
      "A test reproduced this bug.",
    );
    const files = shown.api.request!.environment.files;
    const config = JSON.parse(
      Buffer.from(
        (
          files.find(
            (file) => file.path === "/workspace/lux-tests/config.json",
          ) as { data: string }
        ).data,
        "base64",
      ).toString(),
    ) as Record<string, unknown>;
    assert.deepEqual(config, {
      runId: shown.run.id,
      marker,
      repository: REPOSITORY,
      commit: COMMIT,
    });
    assert(files.some((file) => file.path === "/workspace/lux-tests/run.cjs"));
    assert(shown.api.input.includes(marker));
    assert.match(
      shown.api.request!.agent.instructions,
      /Only Lux's runner may install/,
    );
    assert.doesNotMatch(
      shown.api.request!.agent.instructions,
      /Do not install, build/,
    );

    // The saved test decides later checks, and the bug's result stays.
    const later = await check(finding.id, "fixed", {
      status: "not_reproduced",
      passes: true,
      test: saved,
      output: "ok",
    });
    assert.equal(later.run.fixResult?.status, "fixed");
    assert.equal(later.finding.reproduction?.status, "reproduced");
    assert.equal(
      fixTestResult(later.finding)!.text,
      "The test passes on the newest code.",
    );
    const swapped = await check(finding.id, "fixed", {
      status: "not_reproduced",
      passes: true,
      test: { ...saved, content: `// ${marker}` },
      output: "ok",
    });
    assert.equal(swapped.finding.fixTest?.status, "not_run");
    assert.match(swapped.finding.fixTest?.reason ?? "", /saved test changed/);

    // The fix: its own result, and a pull request that says both.
    const writes: { path: string; body: unknown }[] = [];
    const github: GithubRequest = async (path, method = "GET", body) => {
      if (method !== "GET") writes.push({ path, body });
      if (path === `/repos/${REPOSITORY}`)
        return {
          full_name: REPOSITORY,
          default_branch: "main",
          private: false,
          permissions: { push: true },
        };
      if (path.endsWith("/git/ref/heads/main"))
        return { object: { sha: COMMIT } };
      if (method === "GET" && path.includes("/git/commits/"))
        return { tree: { sha: "tree" } };
      if (path.endsWith("/pulls"))
        return {
          number: 7,
          html_url: `https://github.com/${REPOSITORY}/pull/7`,
          draft: true,
          head: { sha: FIXED },
        };
      return { sha: FIXED };
    };
    const { snapshot, repair } = await prepareRepair(
      store,
      { findingId: finding.id },
      github,
    );
    assert.deepEqual(repair.repositoryTest, { marker, saved });
    const encode = (text: string) => Buffer.from(text).toString("base64");
    const payload = (changes: Record<string, unknown> = {}) => ({
      kind: "test",
      summary: "Count every item",
      description: "The loop skipped the first item.",
      files: [
        { path: "src/total.js", content: encode("fixed") },
        { path: saved.path, content: encode(saved.content) },
      ],
      test: { path: saved.path, directory: ".", runner: "node" },
      checks: [
        { name: "before", code: 1, output: failing },
        { name: "after", code: 0, output: "ok" },
        { name: "test", code: 0, output: "ok" },
      ],
      ...changes,
    });
    const attempt = async (
      changes: Record<string, unknown>,
      fix: Record<string, unknown> = {
        status: "passes",
        output: "ok ```` out",
        checks: [],
      },
    ) => {
      const run = await store.insert("run", {
        ...base,
        snapshot,
        repair,
        state: "running",
        testResult: {
          commit: COMMIT,
          status: "reproduced",
          test: saved,
          output: failing,
          fix: fix as NonNullable<Run["testResult"]>["fix"],
        },
      });
      writes.length = 0;
      return publishRepair(store, run, payload(changes), github);
    };
    for (const [changes, reason] of [
      [
        {
          files: [
            { path: "src/total.js", content: encode("x") },
            { path: saved.path, content: encode("") },
          ],
        },
        /changed the saved test/,
      ],
      [
        {
          files: [
            { path: saved.path, content: encode(saved.content) },
            { path: "package.json", content: encode("{}") },
          ],
        },
        /decides how tests run/,
      ],
      [
        {
          files: [
            { path: saved.path, content: encode(saved.content) },
            { path: "lib/a.js", content: encode("x") },
          ],
        },
        /outside the source/,
      ],
      [
        {
          checks: [
            { name: "before", code: 1, output: "" },
            { name: "after", code: 0, output: "" },
          ],
        },
        /Every check must pass/,
      ],
      [
        {
          checks: [
            { name: "before", code: 0, output: "" },
            { name: "after", code: 0, output: "" },
            { name: "test", code: 0, output: "" },
          ],
        },
        /Every check must pass/,
      ],
    ] as const) {
      await assert.rejects(attempt(changes), reason);
      assert.equal(writes.length, 0, "Nothing reached GitHub");
    }
    await assert.rejects(attempt({}, { status: "fails" }), /pass with it/);

    // From the finished sandbox to the saved result.
    const fixing = await store.insert("run", {
      ...base,
      snapshot,
      repair,
      state: "queued",
    });
    const report = {
      findings: [],
      blockers: ["No fix"],
      coverage: { tested: [], notTested: [] },
      blockersStoppedTesting: true,
    };
    const api = new FinishedAPI(report, (runId) => ({
      "repository-test.json": {
        version: 1,
        runId,
        commit: COMMIT,
        status: "reproduced",
        test: saved,
        output: failing,
        fix: {
          status: "not_run",
          reason:
            "`vitest.config.js` decides how tests run, so a fix can't change it.",
        },
      },
    }));
    for (let step = 0; step < 4; step++)
      await reconcileVanillaRun(store, fixing.id, api);
    const refused = await store.get("finding", finding.id);
    assert.equal(refused.reproduction?.status, "reproduced");
    assert.equal(
      fixTestResult(refused)!.text,
      "Lux couldn't test the draft fix. `vitest.config.js` decides how tests run, so a fix can't change it.",
    );
    assert.match(api.input, /You can't change the test/);
    assert.equal((await store.get("run", fixing.id)).state, "blocked");

    await store.update("finding", finding.id, {
      fixTest: {
        status: "passes",
        source: "draft",
        commit: COMMIT,
        runId: "",
        checkedAt: "",
      },
    });
    const result = await attempt({
      setupChange: "Add `src` to `vitest.config.js`.",
    });
    assert.equal(result.number, 7);
    const { body } = writes.at(-1)!.body as { body: string };
    assert.match(
      body,
      /\*\*The bug:\*\* `test\/total\.test\.js` reproduces it\./,
    );
    assert.match(
      body,
      /\*\*The fix:\*\* the same test passes with it\. These scripts pass too: `test`\./,
    );
    assert.match(body, /\*\*Still needed:\*\* Add `src`/);
    assert(body.includes(`Commit: ${FIXED}`), "Recovery finds the commit here");
    assert(body.includes("`````text\nok ```` out\n`````"), body);
    const tree = writes.find(({ path }) => path.endsWith("/git/trees"))!
      .body as {
      tree: { path: string }[];
    };
    assert.deepEqual(
      tree.tree.map(({ path }) => path),
      ["src/total.js", saved.path],
    );
  },
);
