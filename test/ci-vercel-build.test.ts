// Failures: the release accepts another source, workflow attempt, project or
// environment; an archive or extracted output changes; secrets enter the public
// environment fingerprint; a production migration runs during CI preparation.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "fixture",
      NEXT_PUBLIC_DEV_ONLY: "true",
    },
    {
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "production",
      DATABASE_URL: "private-production",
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
