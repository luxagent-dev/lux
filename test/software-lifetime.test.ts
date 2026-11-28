// Failure cases: valid work outlives the old command limit; cancellation leaves
// no child running; an explicit caller deadline still bounds repair checks.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import * as Effect from "effect/Effect";
import { executionTask } from "../src/execution-scope.ts";
import { execute } from "../src/software.ts";

test("commands use run cancellation rather than a 30-second lifetime", async () => {
  const root = join(tmpdir(), `lux-command-lifetime-${randomUUID()}`);
  await mkdir(root);
  try {
    const started = Date.now();
    const result = await execute(
      process.execPath,
      ["-e", "setTimeout(() => console.log('finished'), 31000)"],
      root,
      process.env,
    );
    assert.equal(result.code, 0);
    assert.match(result.output, /finished/);
    const controller = new AbortController();
    const pidFile = join(root, "child.pid");
    const cancelled = Effect.runPromise(
      executionTask(() =>
        execute(
          process.execPath,
          [
            "-e",
            `require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(()=>{},1000)`,
            pidFile,
          ],
          root,
          process.env,
        ),
      ),
      { signal: controller.signal },
    );
    // Attach before aborting so a rejected task never becomes unhandled.
    const stopped = assert.rejects(cancelled);
    let pid = 0;
    for (let attempt = 0; attempt < 100 && !pid; attempt++) {
      pid = Number(await readFile(pidFile, "utf8").catch(() => ""));
      if (!pid) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert(pid, "The command must start before cancellation.");
    controller.abort();
    await stopped;
    assert.throws(() => process.kill(pid, 0));
    await assert.rejects(
      execute(
        process.execPath,
        ["-e", "setInterval(()=>{},1000)"],
        root,
        process.env,
        50,
      ),
      /limit/,
    );
    await mkdir("test-results", { recursive: true });
    await writeFile(
      "test-results/software-lifetime.json",
      JSON.stringify(
        {
          command: "node --test test/software-lifetime.test.ts",
          elapsedMs: Date.now() - started,
          result,
          cancelledPid: pid,
          childExited: true,
          explicitDeadlineEnforced: true,
        },
        null,
        2,
      ),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
