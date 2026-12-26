// Failures: a pull request workflow reads the production settings or the
// private keys in the deployable build; a changed, older or foreign file is
// released; the build job gets the token; a secret is printed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  oneTimeSealKey,
  open,
  seal,
  sealContext,
  tokenKey,
  tokenSealKey,
} from "../scripts/ci-sealed-build.mjs";

const token = "test-token-0123456789abcdef";
const run = {
  CANDIDATE: "a".repeat(40),
  GITHUB_RUN_ID: "123",
  GITHUB_RUN_ATTEMPT: "1",
};
const context = sealContext("build", run);
const refused = /changed, or belongs to another run or key/;

test("a sealed build opens only with the same token, commit, run and bytes", () => {
  const build = Buffer.from("private build ".repeat(1000));
  const sealed = seal(build, tokenSealKey(token, context), context);
  assert(open(sealed, tokenKey(token, context), context).equals(build));
  assert(!sealed.includes("private build"));

  const attempt = (
    file: Buffer,
    { by = token, as = context }: { by?: string; as?: string } = {},
  ) => open(file, tokenKey(by, as), as);
  assert.throws(() => attempt(sealed, { by: `${token}0` }), refused);
  for (const as of [
    sealContext("settings", run),
    sealContext("build", { ...run, CANDIDATE: "b".repeat(40) }),
    sealContext("build", { ...run, GITHUB_RUN_ID: "124" }),
    sealContext("build", { ...run, GITHUB_RUN_ATTEMPT: "2" }),
  ])
    assert.throws(() => attempt(sealed, { as }), refused, as);
  // The salt, the sender's key, the nonce, the build and its tag. The top bit
  // of an X25519 key has no meaning, so change a low bit.
  for (const at of [0, 32, 64, 76, 5000, sealed.length - 1]) {
    const changed = Buffer.from(sealed);
    changed[at]! ^= 1;
    assert.throws(() => attempt(changed), refused, `byte ${at}`);
  }
  // A sender's key of zeros would make the shared secret predictable.
  const zeros = Buffer.from(sealed);
  zeros.fill(0, 32, 64);
  assert.throws(() => attempt(zeros), refused);
  assert.throws(() => attempt(sealed.subarray(0, -1)), refused);
  assert.throws(() => attempt(sealed.subarray(0, 40)), /cut off/);
});

test("every run and every file gets its own key", () => {
  const key = tokenSealKey(token, context);
  assert.notEqual(tokenSealKey(token, context), key);
  const build = Buffer.from("the same build");
  assert(!seal(build, key, context).equals(seal(build, key, context)));
  const [own, other] = [oneTimeSealKey(), oneTimeSealKey()];
  const settings = seal(build, own.key, context);
  assert(open(settings, () => own.privateKey, context).equals(build));
  assert.throws(() => open(settings, () => other.privateKey, context), refused);

  for (const bad of ["short", undefined])
    assert.throws(() => tokenKey(bad, context), /token is required/);
  assert.throws(() => seal(build, "", context), /key for this file/);
  assert.throws(() => sealContext("build", { ...run, GITHUB_RUN_ID: "" }));
});

test("the jobs hand over settings and a build without printing or keeping a secret", async () => {
  const root = await mkdtemp(join(tmpdir(), "lux-seal-"));
  const script = resolve("scripts/ci-sealed-build.mjs");
  const printed: string[] = [];
  // Every job has its own folder. Only named files cross between them.
  const job = async (name: string) => {
    const cwd = join(root, name);
    await mkdir(join(cwd, "temp"), { recursive: true });
    const execute = (args: string[], extra: Record<string, string> = {}) => {
      const result = spawnSync(process.execPath, [script, ...args], {
        cwd,
        encoding: "utf8",
        env: {
          NODE_ENV: "test",
          PATH: process.env.PATH,
          TMPDIR: join(cwd, "temp"),
          RUNNER_TEMP: join(cwd, "temp"),
          GITHUB_OUTPUT: join(cwd, "outputs"),
          ...run,
          ...extra,
        },
      });
      printed.push(result.stdout + result.stderr);
      return result;
    };
    const output = async (key: string) =>
      new RegExp(`^${key}=(.+)$`, "m").exec(
        await readFile(join(cwd, "outputs"), "utf8"),
      )![1]!;
    const path = (file: string) => join(cwd, file);
    return { execute, output, path };
  };
  const succeed = ({
    status,
    stderr,
  }: {
    status: number | null;
    stderr: string;
  }) => assert.equal(status, 0, stderr);
  const crossed: Buffer[] = [];
  const cross = async (file: string, from: any, to: any) => {
    const data = await readFile(from.path(file));
    crossed.push(data);
    await writeFile(to.path(file), data);
  };
  try {
    const [build, settings, mini] = await Promise.all(
      ["build", "settings", "mini"].map(job),
    );
    succeed(build!.execute(["ask", "settings-key.txt"]));
    assert.equal(
      (await stat(build!.path("temp/lux-settings-key"))).mode & 0o777,
      0o600,
    );
    await cross("settings-key.txt", build, settings);

    await mkdir(settings!.path(".vercel"));
    await writeFile(settings!.path(".vercel/project.json"), "{}");
    await writeFile(
      settings!.path(".vercel/.env.production.local"),
      "CRON_SECRET=private-setting",
    );
    const encrypt = ["settings", "settings-key.txt", "sealed-settings.bin"];
    assert.notEqual(settings!.execute(encrypt).status, 0, "needs the token");
    succeed(settings!.execute(encrypt, { VERCEL_TOKEN: token }));
    await cross("sealed-settings.bin", settings, build);

    succeed(build!.execute(["receive", "sealed-settings.bin"]));
    assert.equal(
      await readFile(build!.path(".vercel/.env.production.local"), "utf8"),
      "CRON_SECRET=private-setting",
    );
    // The one-time key is gone, so nobody can open the settings again.
    assert.deepEqual(await readdir(build!.path("temp")), []);
    assert.notEqual(
      build!.execute(["receive", "sealed-settings.bin"]).status,
      0,
    );

    await writeFile(build!.path("vercel-build.tgz"), "archive with keys");
    await writeFile(build!.path("vercel-build.json"), '{"passed":true}');
    succeed(
      build!.execute(["seal", "sealed-build.bin"], {
        LUX_SEAL_KEY: await build!.output("seal-key"),
      }),
    );
    await cross("sealed-build.bin", build, mini);

    const digest = await build!.output("sha256");
    const decrypt = (extra: Record<string, string>) =>
      mini!.execute(["open", "sealed-build.bin"], extra);
    for (const wrong of [
      { VERCEL_TOKEN: `${token}0`, LUX_SEALED_SHA256: digest },
      { VERCEL_TOKEN: token, LUX_SEALED_SHA256: "0".repeat(64) },
      { VERCEL_TOKEN: token },
      { LUX_SEALED_SHA256: digest },
    ])
      assert.notEqual(decrypt(wrong as Record<string, string>).status, 0);
    assert.deepEqual((await readdir(mini!.path("."))).sort(), [
      "sealed-build.bin",
      "temp",
    ]);
    succeed(decrypt({ VERCEL_TOKEN: token, LUX_SEALED_SHA256: digest }));
    assert.equal(
      await readFile(mini!.path("vercel-build.tgz"), "utf8"),
      "archive with keys",
    );
    assert.equal(
      await readFile(mini!.path("vercel-build.json"), "utf8"),
      '{"passed":true}',
    );

    for (const secret of [token, "private-setting", "archive with keys"]) {
      for (const text of printed) assert(!text.includes(secret));
      for (const data of crossed) assert(!data.includes(secret));
    }
    for (const file of await readdir(join(root, "build"), {
      recursive: true,
      withFileTypes: true,
    }))
      if (file.isFile())
        assert(
          !(await readFile(join(file.parentPath, file.name))).includes(token),
          `The build job has the token in ${file.name}.`,
        );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
