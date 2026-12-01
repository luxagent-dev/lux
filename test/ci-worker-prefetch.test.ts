// Failures: prefetch becomes authority for a worker, silently ignores registry
// authentication/transport failures, or defeats an explicitly cold-cache run.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
test("worker prefetch caches only dependency layers and preserves strict final-image ownership", async () => {
  const root = await mkdtemp(join(tmpdir(), "lux-prefetch-"));
  const calls = join(root, "calls.jsonl");
  try {
    const sha = (
      await promisify(execFile)("git", ["rev-parse", "HEAD"])
    ).stdout.trim();
    const platform = join(root, "platform.mjs");
    await writeFile(
      platform,
      "Object.defineProperty(process,'platform',{value:'linux'});",
    );
    await writeFile(
      join(root, "podman"),
      `#!/usr/bin/env node
import{appendFileSync}from'node:fs';
const args=process.argv.slice(2);appendFileSync(process.env.PREFETCH_CALLS,JSON.stringify(args)+'\\n');
if(args[0]==='pull'&&process.env.PREFETCH_ERROR){console.error(process.env.PREFETCH_ERROR);process.exit(125);}
`,
      { mode: 0o755 },
    );
    const run = (extra: Partial<NodeJS.ProcessEnv> = {}) =>
      promisify(execFile)(
        process.execPath,
        [
          "--import",
          platform,
          resolve("scripts/ci-images.mjs"),
          "prefetch-worker",
        ],
        {
          env: {
            ...process.env,
            PATH: root + ":" + process.env.PATH,
            PREFETCH_CALLS: calls,
            GH_TOKEN: "synthetic-registry-token",
            GITHUB_ACTIONS: "true",
            GITHUB_REPOSITORY: "gholtzap/lux",
            GITHUB_REF: "refs/heads/main",
            CANDIDATE: sha,
            LUX_CI_COLD_CACHE: "false",
            ...extra,
          },
          timeout: 10000,
        },
      );
    await run();
    const commands = (await readFile(calls, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      commands.map((args) => args[0]),
      ["login", "pull"],
    );
    assert.match(
      commands[1].at(-1),
      /^ghcr.io\/gholtzap\/lux-ci-worker:deps-[a-f0-9]{64}$/,
    );
    await run({ PREFETCH_ERROR: "manifest unknown: not found" });
    await assert.rejects(run({ PREFETCH_ERROR: "unauthorized" }));
    await assert.rejects(run({ PREFETCH_ERROR: "connection refused" }));
    const before = await readFile(calls, "utf8");
    await run({ LUX_CI_COLD_CACHE: "true" });
    assert.equal(await readFile(calls, "utf8"), before);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
