// Failures: preparation serializes independent builds, a failed build permits
// promotion, a stale image is reused, or preparation changes a running service.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

test("release preparation overlaps builds and retains the exact Discord image for recovery", async () => {
  const root = await mkdtemp(join(tmpdir(), "lux-release-prepare-"));
  await mkdir(join(root, "scripts"));
  for (const name of ["release", "release-discord"])
    await writeFile(
      join(root, `scripts/${name}.mjs`),
      `
import assert from 'node:assert/strict';
import {writeFile,readFile} from 'node:fs/promises';
import {setTimeout} from 'node:timers/promises';
assert.equal(process.argv[2],'prepare');
await writeFile('${name}.started',String(Date.now()));
await setTimeout(200);
if(process.env.FAIL_PREPARATION==='${name}') throw Error('Deliberate build failure');
await writeFile('${name === "release" ? "release-receipt" : "discord-image"}.json',JSON.stringify({sha:'a'.repeat(40),image:'registry.fly.io/test@sha256:'+ 'b'.repeat(64)}));
await writeFile('${name}.finished',String(Date.now()));
`,
    );
  try {
    const command = [resolve("scripts/release-prepare.mjs")];
    await promisify(execFile)(process.execPath, command, {
      cwd: root,
      timeout: 10000,
    });
    const start = await Promise.all(
      ["release", "release-discord"].map(async (name) =>
        Number(await readFile(join(root, `${name}.started`), "utf8")),
      ),
    );
    const end = await Promise.all(
      ["release", "release-discord"].map(async (name) =>
        Number(await readFile(join(root, `${name}.finished`), "utf8")),
      ),
    );
    assert(Math.max(...start) < Math.min(...end));
    const receipt = JSON.parse(
      await readFile(join(root, "release-receipt.json"), "utf8"),
    );
    assert.equal(receipt.discordPrepared.sha, receipt.sha);
    for (const name of ["release", "release-discord"])
      await assert.rejects(
        promisify(execFile)(process.execPath, command, {
          cwd: root,
          env: { ...process.env, FAIL_PREPARATION: name },
          timeout: 10000,
        }),
      );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
