import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import {
  connectorHeartbeatInput,
  connectorInput,
} from "../src/connector-inputs.ts";
import { jsonBody } from "../src/request-body.ts";
import { serviceAccountInput } from "../src/service-account-inputs.ts";
import { UserError } from "../src/user-error.ts";
import { WORKER_PROTOCOL } from "../src/worker-protocol.ts";
import { billingProfileUpdateInput } from "../src/workspace-billing-inputs.ts";

test("request handlers load without the hosted API entry point", () => {
  const handlers = [
    "./src/workspace-billing.ts",
    "./src/connector-api.ts",
    "./src/service-accounts.ts",
    "./src/workspace-data-api.ts",
    "./src/customer-lifecycle.ts",
  ];
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { registerHooks } from "node:module";
       import { pathToFileURL } from "node:url";
       const root = pathToFileURL(process.cwd() + "/");
       const hostedAPI = new URL("./src/hosted-api.ts", root).href;
       registerHooks({ resolve(specifier, context, next) {
         const resolved = next(specifier, context);
         if (resolved.url === hostedAPI)
           throw new Error("Import jsonBody from request-body.ts instead of hosted-api.ts. Requested by " + context.parentURL);
         return resolved;
       }});
       for (const handler of ${JSON.stringify(handlers)}) await import(handler);`,
    ],
    { cwd: new URL("..", import.meta.url), stdio: "pipe" },
  );
});

test("service account JSON keeps its default role and parse error", async () => {
  const request = (body: string) =>
    new Request("https://lux.example/api/workspace/service-accounts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
  assert.deepEqual(
    serviceAccountInput.parse(await jsonBody(request('{"name":" Example "}'))),
    { name: "Example", role: "operator" },
  );
  await assert.rejects(
    jsonBody(request("{")),
    (error: unknown) =>
      error instanceof UserError &&
      error.status === 400 &&
      error.message === "Invalid JSON.",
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

test("connector JSON preserves settings, heartbeat defaults and the smaller cap", async () => {
  const request = (body: string) =>
    new Request("https://lux.example/api/connector", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
  const settings = {
    name: "Staging",
    origins: ["https://staging.example"],
    image: "sha256:" + "a".repeat(64),
  };
  assert.deepEqual(
    connectorInput.parse(await jsonBody(request(JSON.stringify(settings)))),
    { ...settings, capacity: 1 },
  );
  const heartbeat = {
    installationId: "00000000-0000-4000-8000-000000000001",
    leaseId: "00000000-0000-4000-8000-000000000002",
    image: settings.image,
    protocol: WORKER_PROTOCOL,
    machines: [],
  };
  const body = JSON.stringify(heartbeat);
  assert.deepEqual(
    connectorHeartbeatInput.parse(
      await jsonBody(request(body.padEnd(16000)), 16000),
    ),
    { ...heartbeat, acceptWork: true },
  );
  await assert.rejects(
    jsonBody(request(body.padEnd(16001)), 16000),
    (error: unknown) =>
      error instanceof UserError &&
      error.status === 413 &&
      error.message === "Request body too large.",
  );
});
