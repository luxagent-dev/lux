import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";

test("native browser uses worker transport without loading the provider", () => {
  const browser = "./src/native-browser-server.ts";
  const transport = "./src/worker-transport.ts";
  const source = readFileSync(
    new URL("../" + browser, import.meta.url),
    "utf8",
  );
  const imports = ts
    .createSourceFile(browser, source, ts.ScriptTarget.Latest)
    .statements.filter(ts.isImportDeclaration)
    .filter((entry) => !entry.importClause?.isTypeOnly)
    .map((entry) => entry.moduleSpecifier)
    .filter(ts.isStringLiteral)
    .map((entry) => entry.text);
  assert(
    imports.includes("./worker-transport.ts") &&
      !imports.includes("./remote.ts"),
    "Import native browser RPC and storage from worker-transport.ts.",
  );

  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import assert from "node:assert/strict";
       import { registerHooks } from "node:module";
       import { pathToFileURL } from "node:url";
       const root = pathToFileURL(process.cwd() + "/");
       const provider = new URL("src/provider.ts", root).href;
       registerHooks({ resolve(specifier, context, next) {
         const resolved = next(specifier, context);
         if (resolved.url === provider)
           throw new Error("Worker transport must not load provider.ts. Keep provider operations in remote.ts.");
         return resolved;
       }});
       const { remoteConnection, remoteStore } = await import(${JSON.stringify(transport)});
       const store = remoteStore(async (operation, method, args) => {
         assert.deepEqual([operation, method, args], ["store", "get", ["run", "example"]]);
         return { id: "example" };
       });
       assert.equal(typeof remoteConnection, "function");
       assert.deepEqual(await store.get("run", "example"), { id: "example" });`,
    ],
    { cwd: new URL("..", import.meta.url), stdio: "pipe" },
  );
});
