// Failure cases: a prepared sandbox reinstalls system packages it already has;
// available upgrades count as missing packages; a sandbox without a package
// checks the browser before installing it; a failed download or package install
// is hidden and the browser check still runs.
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

async function setup(fails: string[]) {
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
    assert.deepEqual(result.calls, [download, inspect, "start --check"]);
    assert.match(result.apt, /APT::Get::Upgrade "false";/);
  });
  await t.test("a sandbox that lacks one", async () => {
    const result = await setup([inspect]);
    assert.deepEqual(result.calls, [
      download,
      inspect,
      packages,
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
