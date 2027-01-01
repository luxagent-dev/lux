// Failures: the release accepts another source, workflow attempt, project or
// environment; an archive or extracted output changes; secrets enter the public
// environment fingerprint; a production migration runs during CI preparation.
import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  rm,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  validateDeployableBuild,
  outputHash,
  publicEnvironmentHash,
  productionBuildEnvironment,
  removeToken,
  verifyDeployableOutput,
} from "../scripts/ci-vercel-build.mjs";

test("deployable artifacts bind the source, attempt, production project and extracted bytes", async () => {
  const root = await mkdtemp(join(tmpdir(), "lux-deployable-"));
  const output = join(root, ".vercel/output");
  const archive = join(root, "vercel-build.tgz");
  await mkdir(output, { recursive: true });
  await writeFile(join(output, "config.json"), '{"version":3}');
  await writeFile(join(output, "app.js"), "tested application");
  await writeFile(archive, "immutable deployable archive");
  const expected = {
    sha: "a".repeat(40),
    tree: "b".repeat(40),
    runId: "123",
    runAttempt: "1",
    nodeMajor: 24,
    projectId: "prj_test",
    orgId: "team_test",
  };
  const receipt = {
    ...expected,
    passed: true,
    buildId: "tested-build",
    environment: "production",
    archiveSha256: createHash("sha256")
      .update("immutable deployable archive")
      .digest("hex"),
    outputSha256: await outputHash(output),
    publicEnvironmentSha256: publicEnvironmentHash({
      NEXT_PUBLIC_TEST: "production",
    }),
  };
  try {
    await validateDeployableBuild(receipt, expected, archive);
    await verifyDeployableOutput(receipt, output);
    for (const change of [
      { sha: "c".repeat(40) },
      { tree: "d".repeat(40) },
      { runId: "124" },
      { runAttempt: "2" },
      { nodeMajor: 22 },
      { projectId: "prj_other" },
      { orgId: "team_other" },
      { environment: "preview" },
      { passed: false },
      { buildId: "" },
      { archiveSha256: "0".repeat(64) },
      { outputSha256: "" },
      { publicEnvironmentSha256: "" },
    ])
      await assert.rejects(
        validateDeployableBuild({ ...receipt, ...change }, expected, archive),
      );
    await writeFile(join(output, "app.js"), "changed after checking");
    await assert.rejects(verifyDeployableOutput(receipt, output));
    await writeFile(archive, "changed archive");
    await assert.rejects(validateDeployableBuild(receipt, expected, archive));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("public configuration changes invalidate the build without storing runtime secrets", () => {
  const original = publicEnvironmentHash({
    NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "public",
    DATABASE_URL: "secret-one",
  });
  assert.equal(
    original,
    publicEnvironmentHash({
      DATABASE_URL: "secret-two",
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "public",
    }),
  );
  assert.notEqual(
    original,
    publicEnvironmentHash({
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "another-project",
    }),
  );
});

test("a prebuilt function cannot silently target a different Node major", async () => {
  const root = await mkdtemp(join(tmpdir(), "lux-output-runtime-"));
  await mkdir(join(root, "functions/app.func"), { recursive: true });
  await writeFile(join(root, "config.json"), '{"version":3}');
  await writeFile(
    join(root, "functions/app.func/.vc-config.json"),
    '{"runtime":"nodejs26.x"}',
  );
  try {
    await assert.rejects(
      verifyDeployableOutput(
        { nodeMajor: 24, outputSha256: await outputHash(root) },
        root,
      ),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// An inherited test key must never override the recorded production key.
test("the real build receives exactly the pulled public production configuration", () => {
  const env = productionBuildEnvironment(
    {
      PATH: "/bin",
      VERCEL_TOKEN: "never-for-the-build",
      LUX_QA_GITHUB_TOKEN: "offline-publisher",
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "fixture",
      NEXT_PUBLIC_DEV_ONLY: "true",
    },
    {
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "production",
      DATABASE_URL: "private-production",
      LUX_QA_APPROVERS: "synthetic-approvers",
    },
  );
  assert.deepEqual(env, {
    PATH: "/bin",
    NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "production",
  });
  assert.equal(
    publicEnvironmentHash(env),
    publicEnvironmentHash({ NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "production" }),
  );
});

// A self-hosted build has no homepage, so its public pages don't link to one.
test("luxagent.dev is never built as a self-hosted server", () => {
  const local = { LUX_IDENTITY: "local" };
  for (const [environment, configuration] of [
    [local, {}],
    [{}, local],
  ] as const)
    assert.throws(
      () => productionBuildEnvironment(environment, configuration),
      /LUX_IDENTITY=local/,
    );
  assert.deepEqual(productionBuildEnvironment({ LUX_IDENTITY: "clerk" }, {}), {
    LUX_IDENTITY: "clerk",
  });
});

test("the downloaded settings reach the build without the Vercel token", async () => {
  const root = await mkdtemp(join(tmpdir(), "lux-settings-"));
  const settings = join(root, ".env.production.local");
  const token = "token-0123456789abcdef";
  try {
    await writeFile(
      settings,
      `CRON_SECRET="kept"\nVERCEL_TOKEN="${token}"\nVERCEL_ENV="production"\n`,
    );
    await writeFile(join(root, "project.json"), "{}");
    await removeToken(root, token);
    assert.equal(
      await readFile(settings, "utf8"),
      'CRON_SECRET="kept"\nVERCEL_ENV="production"\n',
    );
    await writeFile(settings, 'LUX_QA_GITHUB_TOKEN="first\nsecond"\n');
    await assert.rejects(
      removeToken(root, token),
      /multiline publisher settings/,
    );
    await writeFile(
      settings,
      'export LUX_QA_GITHUB_TOKEN = "offline-publisher"\n',
    );
    await assert.rejects(removeToken(root, token), /publisher settings/);
    await writeFile(settings, 'export VERCEL_TOKEN = "another-token"\n');
    await assert.rejects(removeToken(root, token), /still define VERCEL_TOKEN/);
    await writeFile(settings, "CRON_SECRET=kept\n");
    await symlink("project.json", join(root, "link"));
    await assert.rejects(removeToken(root, token), /must not contain links/);
    await rm(join(root, "link"));
    await writeFile(join(root, "project.json"), JSON.stringify({ token }));
    await assert.rejects(removeToken(root, token), (error: Error) => {
      assert.match(error.message, /^project\.json holds the Vercel token/);
      return !error.message.includes(token);
    });
    await assert.rejects(removeToken(root, undefined), /token is required/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Runs the real commands with a stand-in for the Vercel CLI, so removing either
// check from the build fails here.
test("the real commands keep the token from the build and private settings from the shared app", async () => {
  const root = await mkdtemp(join(tmpdir(), "lux-app-build-"));
  const script = resolve("scripts/ci-vercel-build.mjs");
  const token = "token-0123456789abcdef";
  const key = "k".repeat(43) + "=";
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  try {
    await mkdir(join(root, "bin"));
    await writeFile(
      join(root, "bin/vercel"),
      `#!${process.execPath}
const fs = require("node:fs");
if (process.argv[2] === "pull") {
  console.log("private pull output");
  console.error("private pull diagnostic");
  fs.mkdirSync(".vercel", { recursive: true });
  fs.writeFileSync(".vercel/project.json", '{"projectId":"prj_test","orgId":"team_test"}');
  fs.writeFileSync(".vercel/.env.production.local", 'NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY="pk_test_public"\\nCRON_SECRET="private-setting-value"\\nLUX_QA_GITHUB_TOKEN="offline-publisher"\\nLUX_QA_APPROVERS="synthetic-approvers"\\nVERCEL_TOKEN="${token}"\\n');
} else {
  if (process.env.VERCEL_TOKEN) throw Error("The build has the token.");
  if (Object.keys(process.env).some(key=>key.startsWith("LUX_QA_"))) throw Error("The build inherited publisher settings.");
  fs.mkdirSync(".next/server", { recursive: true });
  fs.mkdirSync("dist", { recursive: true });
  fs.writeFileSync(".next/BUILD_ID", "test");
  fs.writeFileSync(".next/prerender-manifest.json", JSON.stringify({ preview: { previewModeId: "a".repeat(32), previewModeSigningKey: "b".repeat(64), previewModeEncryptionKey: "c".repeat(64) } }));
  fs.writeFileSync(".next/server/server-reference-manifest.json", JSON.stringify({ encryptionKey: "${key}" }));
  fs.writeFileSync("dist/app.js", process.env.LEAK ? "private-setting-value" : "public");
}
`,
      { mode: 0o755 },
    );
    git("init", "--quiet");
    await writeFile(join(root, ".gitignore"), "*\n");
    git("add", "--force", ".gitignore");
    git(
      ..."-c user.name=CI -c user.email=ci@example.test -c core.hooksPath=/dev/null -c commit.gpgsign=false commit --quiet -m Fixture".split(
        " ",
      ),
    );
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${join(root, "bin")}:${process.env.PATH}`,
      GITHUB_ACTIONS: "true",
      GITHUB_REF: "refs/heads/main",
      GITHUB_OUTPUT: join(root, "outputs"),
      CANDIDATE: git("rev-parse", "HEAD"),
      LUX_CI_DIAGNOSTIC: "false",
      LUX_CI_SHARED_BROWSER_BUILD: "false",
      LUX_EXPECTED_PUBLIC_CONFIGURATION: "",
      VERCEL_TOKEN: token,
      LUX_QA_GITHUB_TOKEN: "offline-publisher",
    };
    delete env.NODE_TEST_CONTEXT;
    const execute = (mode: string, extra = {}) =>
      spawnSync("node", [script, mode], {
        cwd: root,
        env: { ...env, ...extra },
        encoding: "utf8",
      });
    assert.notEqual(execute("create-application").status, 0);
    const configured = execute("configure");
    assert.equal(configured.status, 0, configured.stderr);
    assert.doesNotMatch(configured.stdout + configured.stderr, /private pull/);
    const settings = await readFile(
      join(root, ".vercel/.env.production.local"),
      "utf8",
    );
    assert(settings.includes("private-setting-value"));
    assert(!settings.includes(token));
    assert(!settings.includes("LUX_QA_"));

    // The old workflow still gives this step the token.
    const built = execute("create-application");
    assert.equal(built.status, 0, built.stderr);
    const receipt = JSON.parse(
      await readFile(join(root, "next-build.json"), "utf8"),
    );
    await writeFile(
      join(root, "vercel-build.tgz"),
      await readFile(join(root, "next-build.tgz")),
    );
    const save = (sha: string) =>
      writeFile(
        join(root, "vercel-build.json"),
        JSON.stringify({ ...receipt, sha }),
      );
    await save("b".repeat(40));
    assert.match(
      execute("verify-handover").stderr,
      /Production build sha mismatch/,
    );
    await save(receipt.sha);
    assert.equal(execute("verify-handover").status, 0);
    const leaked = execute("create-application", { LEAK: "1" });
    assert.notEqual(leaked.status, 0);
    assert.match(leaked.stderr, /shared app copy contains CRON_SECRET/);
    assert(!leaked.stderr.includes("private-setting-value"));
    await assert.rejects(readFile(join(root, "next-build.tgz")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
