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

test("worker message links load without app or dashboard modules", () => {
  const entry = "./src/message-links.ts";
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      String.raw`import { registerHooks } from "node:module";
       import { pathToFileURL } from "node:url";
       const root = pathToFileURL(process.cwd() + "/");
       const excluded = ["app/", "web/"].map(dir => new URL(dir, root).href);
       registerHooks({ resolve(specifier, context, next) {
         const resolved = next(specifier, context);
         if (excluded.some(dir => resolved.url.startsWith(dir)))
           throw new Error("Worker message links must load without app or web files. Move the shared code into src. Imported " + resolved.url + " from " + context.parentURL);
         return resolved;
       }});
       const { messageLinks } = await import(${JSON.stringify(entry)});
       const links = await messageLinks("https://lux.example", "github");
       if (links.url("finding", "example") !== "https://lux.example/#finding/example")
         throw new Error("The worker could not produce a GitHub finding link");`,
    ],
    { cwd: new URL("..", import.meta.url), stdio: "pipe" },
  );
});

test("finding list history loads without the public page catalog", () => {
  const entry = "./web/finding-view-memory.ts";
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { registerHooks } from "node:module";
       import { pathToFileURL } from "node:url";
       const catalog = pathToFileURL("app/content-pages.ts").href;
       registerHooks({ resolve(specifier, context, next) {
         const resolved = next(specifier, context);
         if (resolved.url === catalog)
           throw new Error("Finding list history loaded public pages through " + context.parentURL);
         return resolved;
       }});
       await import(${JSON.stringify(entry)});`,
    ],
    { cwd: new URL("..", import.meta.url), stdio: "pipe" },
  );
});
