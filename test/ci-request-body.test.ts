import { execFileSync } from "node:child_process";
import { test } from "node:test";

test("the shared JSON parser loads without domain schemas", () => {
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { registerHooks } from "node:module";
       const domain = import.meta.resolve("./src/domain.ts");
       registerHooks({ resolve(specifier, context, next) {
         const resolved = next(specifier, context);
         if (resolved.url === domain)
           throw new Error("The JSON parser must not load domain schemas. Requested by " + context.parentURL);
         return resolved;
       }});
       await import(${JSON.stringify("./src/request-body.ts")});`,
    ],
    { cwd: new URL("..", import.meta.url), stdio: "pipe" },
  );
});
