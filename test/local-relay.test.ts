import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout } from "node:timers/promises";
import { test } from "node:test";
import { stopRelay } from "../scripts/local.ts";

test("relay shutdown stops the launcher and its child", async () => {
  const launcher = spawn(
    process.execPath,
    [
      "-e",
      `const {spawn}=require('node:child_process');
      spawn(process.execPath,['-e','console.log("ready");setInterval(()=>{},1000)'],{stdio:'inherit'});
      setInterval(()=>{},1000);`,
    ],
    { detached: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  try {
    await once(launcher.stdout, "data", {
      signal: AbortSignal.timeout(5000),
    });
    const closed = once(launcher, "close", {
      signal: AbortSignal.timeout(5000),
    });
    stopRelay(launcher);
    await closed;
    assert.throws(() => process.kill(launcher.pid!, 0), { code: "ESRCH" });
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        process.kill(-launcher.pid!, 0);
      } catch (error) {
        assert.equal((error as NodeJS.ErrnoException).code, "ESRCH");
        return;
      }
      await setTimeout(50);
    }
    assert.fail("A relay process survived shutdown.");
  } finally {
    stopRelay(launcher);
  }
});
