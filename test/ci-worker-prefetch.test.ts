// Failures: prefetch becomes authority for a worker, silently ignores registry
// authentication/transport failures, or defeats an explicitly cold-cache run.
// The first download of a new layer is stopped while it still makes progress.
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
    const limits = join(root, "limits.jsonl");
    await writeFile(
      platform,
      `import childProcess from "node:child_process";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
Object.defineProperty(process, "platform", { value: "linux" });
const { spawnSync } = childProcess;
childProcess.spawnSync = (command, args, options) => {
  if (args[0] === "pull")
    appendFileSync(${JSON.stringify(limits)}, options.timeout + "\\n");
  return spawnSync(command, args, options);
};
syncBuiltinESMExports();
`,
    );
    await writeFile(
      join(root, "podman"),
      `#!/usr/bin/env node
import{appendFileSync,existsSync,writeFileSync}from'node:fs';
const args=process.argv.slice(2);appendFileSync(process.env.PREFETCH_CALLS,JSON.stringify(args)+'\\n');
if(args.some(arg=>arg.startsWith('--retry'))){console.error('unknown flag: --retry');process.exit(125);}
if(args[0]==='pull'&&process.env.PREFETCH_ERROR){const once=process.env.PREFETCH_ONCE; if(!once||!existsSync(once)){if(once)writeFileSync(once,'seen');console.error(process.env.PREFETCH_ERROR);process.exit(125);}}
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
            GITHUB_REPOSITORY: "luxagent-dev/lux",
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
      /^ghcr.io\/luxagent-dev\/lux-ci-worker:deps-[a-f0-9]{64}$/,
    );
    const [limit] = (await readFile(limits, "utf8")).split("\n").map(Number);
    assert(
      limit! > 170_000 && limit! <= 180_000,
      "A new layer has three minutes to download, not one.",
    );
    const recovered = await run({
      PREFETCH_ERROR:
        "received unexpected HTTP status: 503 The server is busy.",
      PREFETCH_ONCE: join(root, "once"),
    });
    assert.equal(JSON.parse(recovered.stdout).state, "hit");
    assert.match(recovered.stderr, /second and final transfer attempt/);
    const pulls = async () =>
      (await readFile(calls, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .filter((args) => args[0] === "pull").length;
    assert.equal(await pulls(), 3);
    await assert.rejects(
      run({
        PREFETCH_ERROR:
          "received unexpected HTTP status: 503 The server is busy.",
      }),
    );
    assert.equal(await pulls(), 5, "A repeated 503 stops after two reads");
    await run({ PREFETCH_ERROR: "manifest unknown: not found" });
    assert.equal(await pulls(), 6);
    await assert.rejects(run({ PREFETCH_ERROR: "unauthorized" }));
    assert.equal(await pulls(), 7, "Credentials are never retried");
    await assert.rejects(run({ PREFETCH_ERROR: "connection refused" }));
    const before = await readFile(calls, "utf8");
    await run({ LUX_CI_COLD_CACHE: "true" });
    assert.equal(await readFile(calls, "utf8"), before);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
