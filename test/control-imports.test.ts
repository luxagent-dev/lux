import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

test("hosted control modules load without Playwright", () => {
  const output = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      String.raw`import { registerHooks } from "node:module";
       registerHooks({ resolve(specifier, context, next) {
         if (/^playwright(?:-core)?(?:\/|$)/.test(specifier))
           throw new Error("Control server must not load Playwright");
         return next(specifier, context);
       }});
       await import("./src/hosted-api.ts");
       await import("./src/dispatch.ts");
       const { Executor } = await import("./src/executor.ts");
       new Executor({});
       console.log("Control imports passed");`,
    ],
    { cwd: new URL("..", import.meta.url), encoding: "utf8" },
  );
  assert.match(output, /Control imports passed/);
});
