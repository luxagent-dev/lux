// The service tests start while the app is still being built. Those that use the
// app wait here until verify.mjs says it is ready.
//
// Failure cases: a test that uses the app starts without it (only listed files
// skip the wait); a file from an earlier run says it is ready (verify.mjs removes
// it first); the build fails (verify.mjs stops the waiting tests).
import { existsSync } from "node:fs";
import { relative } from "node:path";
import { setTimeout } from "node:timers/promises";
import { testsWithoutApp } from "./test-shards.mjs";

const ready = process.env.LUX_CI_APP_READY;
delete process.env.LUX_CI_APP_READY;
if (ready && !testsWithoutApp.includes(relative("", process.argv[1])))
  while (!existsSync(ready)) await setTimeout(100);
