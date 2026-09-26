import { test } from "node:test";
import assert from "node:assert/strict";
import { importOpenApi, importWorkflow } from "../src/product-contracts.ts";
import { agentSchema, inScope, overlap } from "../src/domain.ts";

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
    source: {
      kind: "openapi",
      name: "orders.yaml",
      location: "/paths/~1orders~1{id}/get/responses/404",
      excerpt: "GET /orders/{id}\nRead an order\nHTTP 404: Order not found",
    },
  });
  const agent = agentSchema.parse({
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
      components: { responses: { Item: { description: "An item" } } },
      paths,
    }),
    "items.json",
  );
  assert.equal(imported.expectations.length, 101);
  assert.equal(
    imported.expectations[0]?.source.location,
    "/paths/~1items~10/get/responses/200",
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
