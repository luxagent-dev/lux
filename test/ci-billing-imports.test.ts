import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { jsonBody } from "../src/request-body.ts";
import { UserError } from "../src/user-error.ts";
import { billingProfileUpdateInput } from "../src/workspace-billing-inputs.ts";

test("workspace billing loads without the hosted API entry point", () => {
  const billing = "./src/workspace-billing.ts";
  const hosted = "./src/hosted-api.ts";
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { registerHooks } from "node:module";
       import { pathToFileURL } from "node:url";
       const root = pathToFileURL(process.cwd() + "/");
       const hostedAPI = new URL(${JSON.stringify(hosted)}, root).href;
       registerHooks({ resolve(specifier, context, next) {
         const resolved = next(specifier, context);
         if (resolved.url === hostedAPI)
           throw new Error("Workspace billing must not load hosted-api.ts. Import jsonBody from request-body.ts instead. Requested by " + context.parentURL);
         return resolved;
       }});
       await import(${JSON.stringify(billing)});`,
    ],
    { cwd: new URL("..", import.meta.url), stdio: "pipe" },
  );
});

test("billing JSON retains its input and request errors", async () => {
  const request = (body?: string, contentType = "application/json") =>
    new Request("https://lux.example/api/workspace/billing", {
      method: "PUT",
      headers: { "content-type": contentType },
      body,
    });
  const profile = {
    companyName: "Example",
    email: "billing@example.test",
    purchaseOrder: "PO-42",
    expectedRevision: "a".repeat(64),
  };
  assert.deepEqual(
    billingProfileUpdateInput.parse(
      await jsonBody(
        request(JSON.stringify(profile), "application/json; charset=utf-8"),
      ),
    ),
    profile,
  );
  for (const [input, status, message] of [
    [request("{}", "text/plain"), 415, "Use JSON requests."],
    [request(), 400, "Request body is required."],
    [request("{"), 400, "Invalid JSON."],
    [
      request(JSON.stringify("x".repeat(128000))),
      413,
      "Request body too large.",
    ],
  ] as const) {
    await assert.rejects(
      jsonBody(input),
      (error: unknown) =>
        error instanceof UserError &&
        error.status === status &&
        error.message === message,
    );
  }
});
