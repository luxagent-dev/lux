// Failures: a different source/tree/run/attempt or changed archive is reused;
// an incomplete build is accepted; existing build and test lanes lose their gate.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { validateProductionBuild } from "../scripts/ci-production-build.mjs";

test("production build artifacts require the exact source and workflow attempt", async () => {
  const root = await mkdtemp(join(tmpdir(), "lux-checked-build-"));
  const archive = join(root, "next-build.tgz");
  const identity = {
    sha: "a".repeat(40),
    tree: "b".repeat(40),
    runId: "123",
    runAttempt: "1",
    nodeMajor: 24,
  };
  const data = Buffer.from("immutable archive");
  await writeFile(archive, data);
  const receipt = {
    ...identity,
    passed: true,
    buildId: "compiled-build",
    archiveSha256: createHash("sha256").update(data).digest("hex"),
  };
  try {
    await validateProductionBuild(receipt, identity, archive);
    for (const change of [
      { sha: "c".repeat(40) },
      { tree: "d".repeat(40) },
      { runId: "124" },
      { runAttempt: "2" },
      { nodeMajor: 22 },
      { passed: false },
      { buildId: "" },
      { archiveSha256: "0".repeat(64) },
    ])
      await assert.rejects(
        validateProductionBuild({ ...receipt, ...change }, identity, archive),
      );
    await writeFile(archive, "changed archive");
    await assert.rejects(validateProductionBuild(receipt, identity, archive));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Real archive round trip: generated assets must survive a clean consumer,
// while foreign attempts, incomplete assets and modified archives are rejected.
test("browser jobs restore one complete build and refuse a foreign or changed archive", async () => {
  const root = await mkdtemp(join(tmpdir(), "lux-browser-build-"));
  const script = new URL("../scripts/ci-production-build.mjs", import.meta.url);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GITHUB_RUN_ID: "123",
    GITHUB_RUN_ATTEMPT: "1",
  };
  delete env.NODE_TEST_CONTEXT;
  const execute = (args: string[]) =>
    spawnSync(process.execPath, args, {
      cwd: root,
      env,
      encoding: "utf8",
    });
  try {
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=CI",
        "-c",
        "user.email=ci@example.test",
        "-c",
        "core.hooksPath=/dev/null",
        "commit",
        "--quiet",
        "--allow-empty",
        "-m",
        "Source",
      ],
      { cwd: root },
    );
    for (const dir of [".next", "dist/web", "public/design-thumbnails"])
      await mkdir(join(root, dir), { recursive: true });
    await writeFile(join(root, ".next/BUILD_ID"), "checked-build");
    await writeFile(join(root, "dist/web/app.js"), "checked browser bundle");
    await writeFile(
      join(root, "dist/native-browser.cjs"),
      "checked native bundle",
    );
    await writeFile(join(root, "public/design-thumbnails/manifest.json"), "{}");
    const save = () =>
      execute([
        "--input-type=module",
        "-e",
        `import {saveProductionBuild} from ${JSON.stringify(script.href)};await saveProductionBuild({browserAssets:true});`,
      ]);
    const saved = save();
    assert.equal(saved.status, 0, saved.stdout + saved.stderr);
    await rm(join(root, "dist"), { recursive: true });
    await rm(join(root, "public/design-thumbnails"), { recursive: true });
    const restore = () => execute([script.pathname, "restore-browser"]);
    const restored = restore();
    assert.equal(restored.status, 0, restored.stdout + restored.stderr);
    assert.equal(
      await readFile(join(root, "dist/web/app.js"), "utf8"),
      "checked browser bundle",
    );
    assert.equal(
      await readFile(join(root, "dist/native-browser.cjs"), "utf8"),
      "checked native bundle",
    );
    assert.equal(
      await readFile(
        join(root, "public/design-thumbnails/manifest.json"),
        "utf8",
      ),
      "{}",
    );
    const path = join(root, "next-build.json");
    const receipt = JSON.parse(await readFile(path, "utf8"));
    for (const change of [
      { sha: "f".repeat(40) },
      { runAttempt: "2" },
      { browserAssets: false },
    ]) {
      await writeFile(path, JSON.stringify({ ...receipt, ...change }));
      assert.notEqual(restore().status, 0);
      assert.equal(
        await readFile(join(root, "dist/web/app.js"), "utf8"),
        "checked browser bundle",
      );
    }
    await writeFile(path, JSON.stringify(receipt));
    await writeFile(join(root, "next-build.tgz"), "changed archive");
    assert.notEqual(restore().status, 0);
    await rm(join(root, "dist/web/app.js"));
    assert.notEqual(
      save().status,
      0,
      "An incomplete browser build cannot be published",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
