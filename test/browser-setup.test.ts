// Failure cases: a prepared sandbox reinstalls system packages it already has;
// available upgrades count as missing packages; a sandbox without a package
// checks the browser before installing it; a failed download or package install
// is hidden and the browser check still runs; the browser check starts before a
// slow download ends; the package check waits for the download.
// Runs the real setup script. Only the sandbox's own commands are replaced.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  nativeBrowserSetup,
  nativeBrowserSetupCommand,
} from "../src/native-browser-runtime.ts";

const download = "install --only-shell chromium ffmpeg";
const inspect = "install-deps --dry-run chromium";
const packages = "install-deps chromium";

async function setup(fails: string[], slowDownload = false) {
  const root = await mkdtemp(join(tmpdir(), "lux-browser-setup-"));
  try {
    const bin = join(root, "bin");
    const workspace = join(root, "workspace");
    const outputs = join(workspace, "outputs/browser");
    const calls = join(root, "calls");
    await mkdir(bin);
    await mkdir(join(workspace, "lux-browser"), { recursive: true });
    const command = (name: string, body: string) =>
      writeFile(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    await command("npm", `echo "${root}/npm"`);
    await command("id", "echo 1000");
    await command(
      "playwright",
      [
        `echo "$*" >>"${calls}"`,
        ...(slowDownload
          ? [
              `if [ "$*" = "${download}" ]; then`,
              `  for i in 1 2 3 4 5 6 7 8 9 10; do [ -e "${root}/apt" ] || sleep 0.5; done`,
              `  [ -e "${root}/apt" ] || exit 1`,
              `  sleep 1; echo "download done" >>"${calls}"`,
              "fi",
            ]
          : []),
        `if [ "$*" = "${inspect}" ]; then cp "$APT_CONFIG" "${root}/apt"; fi`,
        `case "$*" in ${fails.map((item) => `"${item}") echo "failed: $*"; exit 1;;`).join(" ")} esac`,
      ].join("\n"),
    );
    await writeFile(
      join(workspace, "lux-browser/start.sh"),
      `echo "start $*" >>"${calls}"\n`,
    );
    await promisify(execFile)(
      "/bin/sh",
      [
        "-c",
        nativeBrowserSetupCommand(
          nativeBrowserSetup.replaceAll("/workspace", workspace),
          outputs,
        ),
      ],
      { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } },
    );
    return {
      calls: (await readFile(calls, "utf8")).trim().split("\n"),
      apt: await readFile(join(root, "apt"), "utf8").catch(() => ""),
      status: await readFile(join(outputs, "browser-startup.json"), "utf8")
        .then(JSON.parse)
        .catch(() => undefined),
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("browser setup installs system packages only when some are missing", async (t) => {
  await t.test("a sandbox that has them", async () => {
    const result = await setup([]);
    assert.deepEqual(
      result.calls.slice(0, 2).sort(),
      [inspect, download].sort(),
    );
    assert.deepEqual(result.calls.slice(2), ["start --check"]);
    assert.match(result.apt, /APT::Get::Upgrade "false";/);
  });
  await t.test("a sandbox that lacks one", async () => {
    const result = await setup([inspect]);
    assert.equal(result.calls.at(-1), "start --check");
    assert(result.calls.includes(download));
    assert(result.calls.indexOf(packages) > result.calls.indexOf(inspect));
  });
  await t.test("a slow download", async () => {
    const result = await setup([], true);
    assert.deepEqual(result.calls.slice(-2), [
      "download done",
      "start --check",
    ]);
  });
  for (const step of [download, packages])
    await t.test(`a failed "${step}"`, async () => {
      const result = await setup([inspect, step]);
      assert(!result.calls.includes("start --check"));
      assert.equal(result.status.ready, false);
      assert.match(result.status.error, new RegExp(`failed: ${step}`));
    });
});
