import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importOpenApi, importWorkflow } from "../src/product-contracts.ts";
import { checkOpenApiResponse } from "../src/openapi-response.ts";
import {
  agentSchema,
  evidenceSummary,
  inScope,
  overlap,
  projectSchema,
} from "../src/domain.ts";
import { Store } from "./sqlite-store.ts";
import { Runner } from "../src/runner.ts";
import { createTarget } from "./target.ts";

test("OpenAPI YAML imports exact operations and cited success results", () => {
  const imported = importOpenApi(
    `openapi: 3.1.0
info:
  title: Orders
  version: 1.0.0
servers:
  - url: https://api.example.test/v1
paths:
  /orders/{id}:
    get:
      summary: Read an order
      responses:
        '200':
          description: The saved order
        '404':
          description: Order not found
`,
    "orders.yaml",
  );
  assert.equal(imported.expectations.length, 2);
  assert.deepEqual(
    imported.rules.map(({ path, methods }) => [path, methods]),
    [["/v1/orders/{id}", ["GET"]]],
  );
  assert.deepEqual(imported.expectations[0], {
    method: "GET",
    path: "/v1/orders/{id}",
    goal: "Read an order",
    expected: "A successful request returns HTTP 200: The saved order",
    response: {
      status: "200",
      location: "/paths/~1orders~1{id}/get/responses/200",
      documentedStatuses: ["200", "404"],
      schemaVersion: "3.1",
      content: [],
    },
    source: {
      kind: "openapi",
      name: "orders.yaml",
      location: "/paths/~1orders~1{id}/get/responses/200",
      excerpt: "GET /orders/{id}\nRead an order\nHTTP 200: The saved order",
    },
  });
  assert.deepEqual(imported.expectations[1], {
    method: "GET",
    path: "/v1/orders/{id}",
    goal: "Read an order — Order not found",
    expected: "When the documented case applies, HTTP 404: Order not found",
    response: {
      status: "404",
      location: "/paths/~1orders~1{id}/get/responses/404",
      documentedStatuses: ["200", "404"],
      schemaVersion: "3.1",
      content: [],
    },
    source: {
      kind: "openapi",
      name: "orders.yaml",
      location: "/paths/~1orders~1{id}/get/responses/404",
      excerpt: "GET /orders/{id}\nRead an order\nHTTP 404: Order not found",
    },
  });
  const agent = agentSchema.parse({
    mode: "first",
    projectId: "project",
    name: "Orders",
    task: "Check orders",
    rules: imported.rules,
    expectations: imported.expectations,
  });
  const snapshot = {
    project: { origin: "https://staging.example.test" },
    agent,
  } as Parameters<typeof inScope>[2];
  assert(inScope("/v1/orders/123", "GET", snapshot));
  assert(!inScope("/v1/orders/123/items", "GET", snapshot));
  assert(!inScope("/v1/orders/123", "POST", snapshot));
  assert(
    !overlap(
      agent,
      agentSchema.parse({
        ...agent,
        rules: [{ path: "/v1/orders/{id}/items", methods: ["GET"] }],
        expectations: [],
      }),
    ),
  );
});

test("saved API responses use documented status, media type, and JSON schema", () => {
  const imported = importOpenApi(
    JSON.stringify({
      openapi: "3.1.0",
      components: {
        schemas: {
          Order: {
            type: "object",
            required: ["id"],
            properties: { id: { type: "integer" } },
          },
        },
      },
      paths: {
        "/orders/{id}": {
          get: {
            responses: {
              "200": {
                description: "An order",
                content: {
                  "application/json": {
                    schema: { $ref: "#/components/schemas/Order" },
                  },
                },
              },
              "404": { description: "Not found" },
            },
          },
        },
      },
    }),
    "orders.json",
  );
  const check = (
    status: number,
    contentType: string,
    body: string,
    expectations = imported.expectations,
  ) =>
    checkOpenApiResponse(
      expectations,
      "https://api.example.test",
      "GET",
      "https://api.example.test/orders/123",
      {
        status,
        headers: { "content-type": contentType },
        bytes: Buffer.from(body),
      },
    )[0]!;
  assert.equal(
    check(200, "application/json; charset=utf-8", '{"id":1}').result,
    "passed",
  );
  const schema = check(200, "application/json", '{"id":"wrong"}');
  assert.equal(schema.result, "mismatch");
  assert.equal(schema.issues[0]?.kind, "schema");
  assert.equal(
    schema.issues[0]?.location,
    "/paths/~1orders~1{id}/get/responses/200/content/application~1json/schema",
  );
  assert.equal(
    check(200, "application/json", "not JSON").issues[0]?.kind,
    "schema",
  );
  assert.equal(
    check(200, "text/plain", "hello").issues[0]?.kind,
    "content_type",
  );
  assert.equal(check(500, "application/json", "{}").issues[0]?.kind, "status");
  assert.equal(check(404, "", "").result, "passed");
  assert.equal(
    check(404, "", "", imported.expectations.slice(0, 1)).result,
    "partial",
  );
  assert.equal(
    checkOpenApiResponse(
      imported.expectations,
      "https://api.example.test",
      "GET",
      "https://other.example.test/orders/123",
      { status: 200, headers: {}, bytes: Buffer.from("{}") },
    ).length,
    0,
  );
});

test("response selection respects explicit, range, and default cases", () => {
  const cases = importOpenApi(
    JSON.stringify({
      openapi: "3.0.3",
      paths: {
        "/items": {
          get: {
            responses: {
              "200": {
                description: "Exact",
                content: {
                  "application/json": {
                    schema: { type: "string", nullable: true },
                  },
                },
              },
              "2XX": { description: "Other success" },
              default: { description: "Other response" },
            },
          },
        },
      },
    }),
    "cases.json",
  ).expectations;
  const check = (status: number, selected = cases) =>
    checkOpenApiResponse(
      selected,
      "https://api.example.test",
      "GET",
      "https://api.example.test/items",
      {
        status,
        headers: { "content-type": "application/json" },
        bytes: Buffer.from(status === 200 ? "null" : ""),
      },
    )[0]!;
  assert.equal(check(200).result, "passed");
  assert.equal(check(201).result, "passed");
  assert.equal(check(503).result, "passed");
  assert.equal(check(200, cases.slice(1)).result, "partial");
});

test("unavailable schema references leave status and media checks usable", () => {
  const expectations = importOpenApi(
    JSON.stringify({
      openapi: "3.1.0",
      paths: {
        "/items": {
          get: {
            responses: {
              "200": {
                description: "Items",
                content: {
                  "application/json": {
                    schema: { $ref: "https://schemas.example.test/item.json" },
                  },
                },
              },
            },
          },
        },
      },
    }),
    "external-schema.json",
  ).expectations;
  const check = checkOpenApiResponse(
    expectations,
    "https://api.example.test",
    "GET",
    "https://api.example.test/items",
    {
      status: 200,
      headers: { "content-type": "application/json" },
      bytes: Buffer.from("{}"),
    },
  )[0]!;
  assert.equal(check.result, "partial");
  assert.equal(check.issues[0]?.kind, "not_checked");
});

test("custom schema dialects are reported as unchecked", () => {
  const expectations = importOpenApi(
    JSON.stringify({
      openapi: "3.1.0",
      jsonSchemaDialect: "https://schemas.example.test/custom",
      paths: {
        "/items": {
          get: {
            responses: {
              "200": {
                description: "Items",
                content: {
                  "application/json": { schema: { type: "object" } },
                },
              },
            },
          },
        },
      },
    }),
    "dialect.json",
  ).expectations;
  const check = checkOpenApiResponse(
    expectations,
    "https://api.example.test",
    "GET",
    "https://api.example.test/items",
    {
      status: 200,
      headers: { "content-type": "application/json" },
      bytes: Buffer.from("{}"),
    },
  )[0]!;
  assert.equal(check.result, "partial");
  assert.match(check.issues[0]?.message ?? "", /dialect/);
});

test("OpenAPI 3.0 response schemas honor write-only and exclusive bounds", () => {
  const expectations = importOpenApi(
    JSON.stringify({
      openapi: "3.0.3",
      paths: {
        "/users": {
          get: {
            responses: {
              "200": {
                description: "User",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      required: ["password", "age"],
                      properties: {
                        password: { type: "string", writeOnly: true },
                        age: {
                          type: "integer",
                          minimum: 0,
                          exclusiveMinimum: true,
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    }),
    "users.json",
  ).expectations;
  const check = (body: string) =>
    checkOpenApiResponse(
      expectations,
      "https://api.example.test",
      "GET",
      "https://api.example.test/users",
      {
        status: 200,
        headers: { "content-type": "application/json" },
        bytes: Buffer.from(body),
      },
    )[0]!;
  assert.equal(check('{"age":1}').result, "passed");
  assert.equal(check('{"age":0}').issues[0]?.kind, "schema");
});

test("plain text numeric responses use their documented schema", () => {
  const expectations = importOpenApi(
    JSON.stringify({
      openapi: "3.1.0",
      paths: {
        "/count": {
          get: {
            responses: {
              "200": {
                description: "Count",
                content: { "text/plain": { schema: { type: "integer" } } },
              },
            },
          },
        },
      },
    }),
    "count.json",
  ).expectations;
  const check = (body: string) =>
    checkOpenApiResponse(
      expectations,
      "https://api.example.test",
      "GET",
      "https://api.example.test/count",
      {
        status: 200,
        headers: { "content-type": "text/plain" },
        bytes: Buffer.from(body),
      },
    )[0]!;
  assert.equal(check("42").result, "passed");
  assert.equal(check("many").issues[0]?.kind, "schema");
});

test("HTTP tool saves a contract mismatch with the response evidence", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-contract-response-"));
  const target = await createTarget();
  const store = new Store(directory);
  const runner = new Runner(store);
  try {
    const imported = importOpenApi(
      JSON.stringify({
        openapi: "3.1.0",
        paths: {
          "/api/session": {
            get: {
              responses: {
                "401": {
                  description: "No session",
                  content: {
                    "application/json": {
                      schema: {
                        type: "object",
                        properties: { authenticated: { const: true } },
                        required: ["authenticated"],
                      },
                    },
                  },
                },
              },
            },
          },
          "/api/login": {
            post: {
              responses: {
                "401": { description: "Invalid credentials" },
              },
            },
          },
        },
      }),
      "session.json",
    );
    const project = store.insert(
      "project",
      projectSchema.parse({
        name: "Session",
        origin: target.origin,
        allowLocal: true,
      }),
    );
    const agent = store.insert(
      "agent",
      agentSchema.parse({
        mode: "first",
        projectId: project.id,
        name: "Session check",
        task: "Check the session response",
        rules: [...imported.rules, { path: "/login", methods: ["GET"] }],
        expectations: imported.expectations,
      }),
    );
    const run = await runner.startRun(agent.id);
    store.update("run", run.id, { state: "running" });
    const evidence = await runner.executor.http(store.get("run", run.id), {
      url: "/api/session",
      method: "GET",
      identity: "customer",
    });
    const saved = store.get("evidence", evidence.id);
    assert.equal(saved.observation.status, 401);
    assert.equal(saved.observation.contractChecks?.[0]?.result, "mismatch");
    assert.equal(
      saved.observation.contractChecks?.[0]?.issues[0]?.kind,
      "schema",
    );
    assert.equal(
      evidenceSummary(saved).observation.contractChecks?.[0]?.result,
      "mismatch",
    );
    await runner.executor.browserAction(store.get("run", run.id), {
      action: "navigate",
      url: "/login",
      identity: "browser",
    });
    await runner.executor.browserAction(store.get("run", run.id), {
      action: "fill",
      selector: "#email",
      value: "person@example.test",
      identity: "browser",
    });
    await runner.executor.browserAction(store.get("run", run.id), {
      action: "fill",
      selector: "#password",
      value: "wrong-password",
      identity: "browser",
    });
    await runner.executor.browserAction(store.get("run", run.id), {
      action: "click",
      selector: "button[type=submit]",
      identity: "browser",
    });
    const { page } = await runner.executor.page(
      store.get("run", run.id),
      "browser",
    );
    await page
      .locator("#result")
      .getByText("Invalid credentials (HTTP 200)")
      .waitFor();
    const browserResponse = store
      .forRun("evidence", run.id)
      .find(
        (item) =>
          item.kind === "browser_network" &&
          item.action.method === "POST" &&
          item.observation.url === `${target.origin}/api/login`,
      );
    assert.equal(
      browserResponse?.observation.contractChecks?.[0]?.issues[0]?.kind,
      "status",
    );
    store.db
      .prepare(
        "UPDATE records SET data=json_remove(data, '$.snapshot.agent.expectations') WHERE id=?",
      )
      .run(run.id);
    const legacyRun = store.get("run", run.id);
    const legacyHttp = await runner.executor.http(legacyRun, {
      url: "/api/session",
      method: "GET",
      identity: "legacy-http",
    });
    assert.equal(legacyHttp.observation.contractChecks, undefined);
    const legacyBrowser = await runner.executor.browserAction(legacyRun, {
      action: "navigate",
      url: "/login",
      identity: "legacy-browser",
    });
    assert.equal(legacyBrowser.observation.url, `${target.origin}/login`);
  } finally {
    await runner.close();
    store.close();
    await target.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("workflow imports explicit goals, results, scope, and line sources", () => {
  const imported = importWorkflow(
    `Scope: POST /session
Goal: Sign in with the test account
Expected: HTTP 200 and a session cookie

Scope: GET /account
Goal: Open the account page
Expected: The account name appears`,
    "login workflow",
  );
  assert.equal(imported.expectations.length, 2);
  assert.equal(imported.expectations[0]?.source.location, "lines 1-3");
  assert.equal(imported.expectations[1]?.source.location, "lines 5-7");
  assert.equal(imported.rules[0]?.path, "/session");
  assert.throws(
    () => importWorkflow("Goal: Sign in\nExpected: Dashboard appears", "guide"),
    /Scope/,
  );
  assert.throws(
    () => importWorkflow("Scope: GET /login\nGoal: Sign in", "guide"),
    /Expected/,
  );
});

test("contract expectations cannot escape agent scope", () => {
  const base = { projectId: "project", name: "Orders", task: "Check orders" };
  const expectation = importWorkflow(
    "Scope: GET /private\nGoal: Read private data\nExpected: HTTP 200",
    "guide",
  ).expectations[0]!;
  assert.throws(
    () =>
      agentSchema.parse({
        mode: "first",
        ...base,
        rules: [{ path: "/public", methods: ["GET"] }],
        expectations: [expectation],
      }),
    /scope/,
  );
  assert.equal(
    importOpenApi(
      '{"openapi":"3.1.0","paths":{"/x":{"get":{"responses":{"404":{"description":"Missing"}}}}}}',
      "errors.json",
    ).expectations[0]?.expected,
    "When the documented case applies, HTTP 404: Missing",
  );
  assert.throws(
    () =>
      agentSchema.parse({
        mode: "first",
        ...base,
        rules: [{ path: "/private", methods: ["GET"] }],
        expectations: Array.from({ length: 100 }, () => ({
          ...expectation,
          expected: "A".repeat(1000),
        })),
      }),
    /60 KB/,
  );
});

test("OpenAPI resolves local response references and leaves large files selectable", () => {
  const paths = Object.fromEntries(
    Array.from({ length: 101 }, (_, index) => [
      `/items/${index}`,
      {
        get: { responses: { "200": { $ref: "#/components/responses/Item" } } },
      },
    ]),
  );
  const imported = importOpenApi(
    JSON.stringify({
      openapi: "3.1.0",
      components: {
        responses: {
          Item: {
            description: "An item",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: { id: { type: "integer" } },
                  required: ["id"],
                },
              },
            },
          },
        },
      },
      paths,
    }),
    "items.json",
  );
  assert.equal(imported.expectations.length, 101);
  assert.equal(
    imported.expectations[0]?.source.location,
    "/paths/~1items~10/get/responses/200",
  );
  assert.equal(
    imported.expectations[0]?.response?.location,
    "/components/responses/Item",
  );
  const checked = checkOpenApiResponse(
    imported.expectations,
    "https://api.example.test",
    "GET",
    "https://api.example.test/items/0",
    {
      status: 200,
      headers: { "content-type": "application/json" },
      bytes: Buffer.from('{"id":"wrong"}'),
    },
  );
  assert.equal(
    checked[0]?.issues[0]?.location,
    "/components/responses/Item/content/application~1json/schema",
  );
  assert.throws(
    () =>
      importOpenApi(
        JSON.stringify({
          openapi: "3.1.0",
          paths: {
            "/items": {
              get: {
                responses: { "200": { $ref: "https://other.test/response" } },
              },
            },
          },
        }),
        "external.json",
      ),
    /local reference/,
  );
});
