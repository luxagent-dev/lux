// Failures: a different source/tree/run/attempt or changed archive is reused;
// an incomplete build is accepted; existing build and test lanes lose their gate;
// the app copy that jobs share holds a private key or setting of the build that
// is deployed, or making the copy changes that build.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { validateProductionBuild } from "../scripts/ci-production-build.mjs";
import { buildKeys, createSharedArchive } from "../scripts/ci-shared-app.mjs";

// Next writes these private keys into every build, in these files.
async function writeKeys(root: string) {
  const keys = {
    previewModeId: randomBytes(16).toString("hex"),
    previewModeSigningKey: randomBytes(32).toString("hex"),
    previewModeEncryptionKey: randomBytes(32).toString("hex"),
  };
  const encryptionKey = randomBytes(32).toString("base64");
  const actions = JSON.stringify({ node: {}, edge: {}, encryptionKey });
  await mkdir(join(root, ".next/server/chunks"), { recursive: true });
  for (const [path, text] of [
    ["prerender-manifest.json", JSON.stringify({ version: 4, preview: keys })],
    ["server/preview-props.json", JSON.stringify(keys)],
    ["server/server-reference-manifest.json", actions],
    [
      "server/server-reference-manifest.js",
      `self.__RSC_SERVER_MANIFEST=${JSON.stringify(actions)}`,
    ],
    ["server/chunks/page.js", "exports.page = 1;"],
  ])
    await writeFile(join(root, ".next", path!), text!);
  return [...Object.values(keys), encryptionKey];
}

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
    await writeKeys(root);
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

test("the app copy that jobs share has none of the deployed build's keys or settings", async () => {
  const root = await mkdtemp(join(tmpdir(), "lux-shared-app-"));
  const read = (path: string) => readFile(join(root, ".next", path), "utf8");
  const paths = [
    "prerender-manifest.json",
    "server/preview-props.json",
    "server/server-reference-manifest.json",
    "server/server-reference-manifest.js",
  ];
  const share = (settings = {}) =>
    createSharedArchive("app.tgz", [".next", "dist"], { root, settings });
  const missing = () =>
    assert.rejects(readFile(join(root, "app.tgz")), { code: "ENOENT" });
  try {
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    await writeFile(join(root, "source.ts"), 'const target = "production";');
    execFileSync("git", ["add", "source.ts"], { cwd: root });
    const keys = await writeKeys(root);
    await mkdir(join(root, ".next/cache"));
    await writeFile(join(root, ".next/cache/.previewinfo"), keys[0]!);
    await mkdir(join(root, "dist"));
    await writeFile(join(root, "dist/app.js"), "bundle");
    await writeFile(
      join(root, ".next/server/chunks/page.js"),
      `exports.key = "${keys[0]}"; exports.target = "production";`,
    );
    const before = await Promise.all(paths.map(read));

    await share({ VERCEL_ENV: "production", TARGET: "production" });

    const copy = join(root, "copy");
    await mkdir(copy);
    execFileSync("tar", ["-xzf", join(root, "app.tgz")], { cwd: copy });
    const text = execFileSync("tar", ["-xzOf", join(root, "app.tgz")], {
      encoding: "utf8",
    });
    for (const key of keys)
      assert(!text.includes(key), "A deployed key is in the shared copy");
    await assert.rejects(readFile(join(copy, ".next/cache/.previewinfo")));
    assert.equal(await readFile(join(copy, "dist/app.js"), "utf8"), "bundle");
    // The copy still runs: every file agrees on new keys of the same shape.
    const copied = await buildKeys(copy);
    assert.deepEqual(
      copied.map((key) => key.length),
      keys.map((key) => key.length),
    );
    for (const path of ["server/preview-props.json", "server/chunks/page.js"])
      assert(
        (await readFile(join(copy, ".next", path), "utf8")).includes(copied[0]),
      );
    // The build that gets deployed keeps its own keys, byte for byte.
    assert.deepEqual(await Promise.all(paths.map(read)), before);
    assert.deepEqual(await buildKeys(root), keys);

    const random = randomBytes(12).toString("hex");
    const address = `https://ping.example/${random}`;
    const pem = `-----BEGIN PRIVATE KEY-----\n${random}\n-----END PRIVATE KEY-----`;
    await writeFile(join(root, "fixture.ts"), "-----BEGIN PRIVATE KEY-----");
    execFileSync("git", ["add", "fixture.ts"], { cwd: root });
    const secret = `sk_${randomBytes(12).toString("hex")}`;
    for (const [path, value] of [
      ["dist/app.js", keys[3]!],
      [".next/server/chunks/page.js", `const key = "${secret}";`],
      [".next/server/chunks/page.js", `fetch("${address}")`],
      [".next/server/chunks/page.js", `const pem = ${JSON.stringify(pem)};`],
    ]) {
      const original = await readFile(join(root, path!), "utf8");
      await writeFile(join(root, path!), value!);
      await assert.rejects(
        share({ PAYMENT_SECRET: secret, PING_URL: address, APP_KEY: pem }),
        (error: Error) => {
          assert.match(
            error.message,
            /build key 4|PAYMENT_SECRET|PING_URL|APP_KEY/,
          );
          assert(!error.message.includes(value!));
          for (const value of [secret, random])
            assert(!error.message.includes(value));
          return true;
        },
      );
      await missing();
      await writeFile(join(root, path!), original);
    }
    // A Next version that stores its keys elsewhere must stop the release.
    await writeFile(join(root, ".next/prerender-manifest.json"), "{}");
    await assert.rejects(share(), /private build keys were not found/);
    await missing();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
