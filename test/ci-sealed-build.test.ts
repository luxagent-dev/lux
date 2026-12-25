// Failures: a pull request workflow reads the private keys in the deployable
// build; a changed, older or foreign file is released; a secret is printed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  open,
  publicSealKey,
  seal,
  sealContext,
} from "../scripts/ci-sealed-build.mjs";

const token = "test-token-0123456789abcdef";
const run = {
  CANDIDATE: "a".repeat(40),
  GITHUB_RUN_ID: "123",
  GITHUB_RUN_ATTEMPT: "1",
};
const context = sealContext(run);

test("a sealed build opens only with the same token, commit, run and bytes", () => {
  const build = Buffer.from("private build ".repeat(1000));
  const sealed = seal(build, publicSealKey(token, context), context);
  assert(open(sealed, token, context).equals(build));
  assert(!sealed.includes("private build"));

  const refused = /changed, or belongs to another run or token/;
  assert.throws(() => open(sealed, `${token}0`, context), refused);
  for (const change of [
    { CANDIDATE: "b".repeat(40) },
    { GITHUB_RUN_ID: "124" },
    { GITHUB_RUN_ATTEMPT: "2" },
  ])
    assert.throws(
      () => open(sealed, token, sealContext({ ...run, ...change })),
      refused,
    );
  // The salt, the sender's key, the nonce, the build and its tag. The top bit
  // of an X25519 key has no meaning, so change a low bit.
  for (const at of [0, 32, 64, 76, 5000, sealed.length - 1]) {
    const changed = Buffer.from(sealed);
    changed[at]! ^= 1;
    assert.throws(() => open(changed, token, context), refused, `byte ${at}`);
  }
  assert.throws(() => open(sealed.subarray(0, -1), token, context), refused);
  assert.throws(() => open(sealed.subarray(0, 40), token, context), /cut off/);
});

test("every run and every build gets its own key", () => {
  const key = publicSealKey(token, context);
  assert.notEqual(publicSealKey(token, context), key);
  const build = Buffer.from("the same build");
  const [first, second] = [
    seal(build, key, context),
    seal(build, key, context),
  ];
  assert(!first.subarray(32).equals(second.subarray(32)));
  assert.throws(() => publicSealKey("short", context), /token is required/);
  assert.throws(() => publicSealKey(undefined, context), /token is required/);
  assert.throws(() => seal(build, "", context), /key for this build/);
  assert.throws(() => sealContext({ ...run, GITHUB_RUN_ID: "" }));
});

test("the commands hand a build over without printing or keeping a secret", async () => {
  const root = await mkdtemp(join(tmpdir(), "lux-seal-"));
  const script = resolve("scripts/ci-sealed-build.mjs");
  const outputs = join(root, "outputs");
  const execute = (mode: string, extra: Record<string, string>) =>
    spawnSync(process.execPath, [script, mode], {
      cwd: root,
      encoding: "utf8",
      env: {
        NODE_ENV: "test",
        PATH: process.env.PATH,
        TMPDIR: root,
        GITHUB_OUTPUT: outputs,
        ...run,
        ...extra,
      },
    });
  const output = async (name: string) =>
    new RegExp(`^${name}=(.+)$`, "m").exec(
      await readFile(outputs, "utf8"),
    )![1]!;
  try {
    await writeFile(join(root, "vercel-build.tgz"), "archive with keys");
    await writeFile(join(root, "vercel-build.json"), '{"passed":true}');
    const results = [execute("key", { VERCEL_TOKEN: token })];
    results.push(execute("seal", { LUX_SEAL_KEY: await output("key") }));
    const digest = await output("sha256");
    await rm(join(root, "vercel-build.tgz"));
    await rm(join(root, "vercel-build.json"));

    const sealed = await readFile(join(root, "sealed-build.bin"));
    const wrong = [
      execute("open", {
        VERCEL_TOKEN: `${token}0`,
        LUX_SEALED_SHA256: digest,
      }),
      execute("open", {
        VERCEL_TOKEN: token,
        LUX_SEALED_SHA256: "0".repeat(64),
      }),
      execute("open", { VERCEL_TOKEN: token }),
    ];
    for (const result of wrong) assert.notEqual(result.status, 0);
    assert.deepEqual((await readdir(root)).sort(), [
      "outputs",
      "sealed-build.bin",
    ]);

    results.push(
      execute("open", { VERCEL_TOKEN: token, LUX_SEALED_SHA256: digest }),
    );
    for (const result of results) assert.equal(result.status, 0, result.stderr);
    assert.equal(
      await readFile(join(root, "vercel-build.tgz"), "utf8"),
      "archive with keys",
    );
    assert.deepEqual(
      JSON.parse(await readFile(join(root, "vercel-build.json"), "utf8")),
      { passed: true },
    );
    for (const secret of [token, "archive with keys"]) {
      for (const { stdout, stderr } of [...results, ...wrong])
        assert(!(stdout + stderr).includes(secret));
      assert(!(await readFile(outputs, "utf8")).includes(secret));
      assert(!sealed.includes(secret));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
