// Failure cases: registration has no CSRF check, callback credentials enter
// browser output or logs, or the generated key is readable by other users.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile, readFile, stat, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

test("registration exchanges the callback on the server and keeps the generated key private", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lux-register-test-")),
    hook = join(dir, "transport.mjs");
  await writeFile(
    hook,
    "globalThis.fetch=async()=>Response.json({id:1,slug:'lux-queue-test',pem:'private-test-key',client_secret:'unused-secret'});",
  );
  const child = spawn(
    process.execPath,
    [
      "--import",
      hook,
      fileURLToPath(new URL("../scripts/queue-register.mjs", import.meta.url)),
    ],
    {
      env: { ...process.env, QUEUE_SETUP_DIR: dir },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  child.stdout.on("data", (data) => {
    output += data;
  });
  const started = await new Promise<{ url: string }>((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(Error("Registration server did not start")),
      10000,
    );
    child.stdout.on("data", () => {
      const line = output.split("\n").find((s) => s.startsWith('{"url":'));
      if (line) {
        clearTimeout(timeout);
        resolve(JSON.parse(line));
      }
    });
    child.once("error", reject);
  });
  try {
    const form = await (await fetch(started.url)).text();
    const manifest = JSON.parse(
      form
        .match(/name="manifest" value="([^"]+)"/)![1]!
        .replaceAll("&quot;", '"')
        .replaceAll("&amp;", "&"),
    );
    const action = form.match(/action="([^"]+)"/)![1]!.replaceAll("&amp;", "&");
    const state = new URL(action).searchParams.get("state")!;
    assert.equal(manifest.default_permissions.administration, undefined);
    assert.equal(manifest.public, false);
    assert.equal(
      (await fetch(new URL("/callback?code=test&state=wrong", started.url)))
        .status,
      400,
    );
    const good = new URL("/callback", started.url);
    good.searchParams.set("code", "test");
    good.searchParams.set("state", state);
    const response = await fetch(good);
    assert.equal(response.status, 200);
    assert(!(await response.text()).includes("private-test-key"));
    const saved = JSON.parse(await readFile(join(dir, "app.json"), "utf8"));
    assert.equal(saved.pem, "private-test-key");
    assert.equal(saved.client_secret, undefined);
    assert.equal((await stat(join(dir, "app.json"))).mode & 0o777, 0o600);
    assert(!output.includes("private-test-key"));
  } finally {
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
    await rm(dir, { recursive: true, force: true });
  }
});
