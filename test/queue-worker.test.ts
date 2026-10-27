// Failure cases: an archive changes after testing, a different worker is loaded,
// or a worker built from another source is reused for production.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

test("the real worker-import command accepts only the checked archive and source", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lux-queue-worker-"));
  const sha = "a".repeat(40),
    workerId = "b".repeat(64);
  const hook = join(dir, "transport.mjs");
  await writeFile(
    hook,
    `import {createRequire,syncBuiltinESMExports} from 'node:module';const child=createRequire(import.meta.url)('node:child_process');child.execFileSync=(cmd,args)=>{if(cmd!=='podman')throw Error(cmd);return args[0]==='load'?'':JSON.stringify([{Id:'sha256:'+ '${workerId}',Config:{Labels:{'org.opencontainers.image.revision':process.env.WRONG_SOURCE?'wrong':'${sha}'}}}])};syncBuiltinESMExports();`,
  );
  await writeFile(join(dir, "worker.oci"), "checked archive");
  await writeFile(
    join(dir, "receipt.json"),
    JSON.stringify({
      sha,
      workerId,
      archiveSha256: createHash("sha256")
        .update("checked archive")
        .digest("hex"),
    }),
  );
  const run = (extra = {}) =>
    promisify(execFile)(
      process.execPath,
      [
        "--import",
        hook,
        fileURLToPath(new URL("../scripts/queue-worker.mjs", import.meta.url)),
      ],
      {
        cwd: dir,
        env: { ...process.env, RELEASE_SHA: sha, ...extra },
        timeout: 10000,
      },
    );
  try {
    await run();
    const saved = JSON.parse(
      await readFile(join(dir, "test-results/checked-worker.json"), "utf8"),
    );
    assert.equal(saved.sha, sha);
    await writeFile(join(dir, "worker.oci"), "checked archive");
    await assert.rejects(
      run({ WRONG_SOURCE: "1" }),
      /worker source does not match/,
    );
    await writeFile(join(dir, "worker.oci"), "changed archive");
    await assert.rejects(run());
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
