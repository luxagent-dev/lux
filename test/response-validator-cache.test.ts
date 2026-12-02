// Failures: Ajv retains evicted schemas; failed compilation leaks a schema;
// releasing compiler references breaks cached validators or dialect isolation.
// Inspect compiler retention directly: heap measurements cannot reliably prove
// this bound through the browser because collection timing is nondeterministic.
import test from "node:test";
import assert from "node:assert/strict";
import { Ajv } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import { checkOpenApiResponse } from "../src/openapi-response.ts";
import type { ContractExpectation } from "../src/domain.ts";

test("response validators retain no unbounded compiler schemas", (t) => {
  const instances = new Set<Ajv | Ajv2020>();
  for (const prototype of [Ajv.prototype, Ajv2020.prototype]) {
    const compile = prototype.compile;
    t.mock.method(
      prototype,
      "compile",
      function (this: Ajv | Ajv2020, schema: object | boolean) {
        instances.add(this);
        return compile.call(this, schema);
      },
    );
  }
  const check = (
    version: "3.0" | "3.1",
    index: number,
    body: string,
    invalid = false,
  ) => {
    const expectation: ContractExpectation = {
      method: "GET",
      path: "/probe",
      goal: "Check the response",
      expected: "Integer",
      source: {
        kind: "openapi",
        name: "probe",
        location: "/probe",
        excerpt: "GET /probe",
      },
      response: {
        status: "200",
        location: "/probe/200",
        documentedStatuses: ["200"],
        schemaVersion: version,
        content: [
          {
            mediaType: "application/json",
            location: "/probe/200/content",
            schema: {
              title: `cache-probe-${version}-${index}`,
              type: invalid ? "invalid-type" : "integer",
              minimum: index,
            },
          },
        ],
      },
    };
    return checkOpenApiResponse(
      [expectation],
      "https://example.test",
      "GET",
      "https://example.test/probe",
      {
        status: 200,
        headers: { "content-type": "application/json" },
        bytes: Buffer.from(body),
      },
    )[0]!;
  };
  for (const version of ["3.0", "3.1"] as const) {
    for (let index = 0; index < 150; index++)
      assert.equal(check(version, index, "999").result, "passed");
    assert.equal(check(version, 149, "0").result, "mismatch");
    assert.equal(check(version, 149, "999").result, "passed");
    assert.equal(check(version, 999, "999", true).result, "partial");
  }
  let retained = 0;
  for (const instance of instances) {
    const cache = (instance as unknown as { _cache: Map<unknown, unknown> })
      ._cache;
    retained += [...cache.keys()].filter(
      (schema) =>
        schema &&
        typeof schema === "object" &&
        "title" in schema &&
        String(schema.title).startsWith("cache-probe-"),
    ).length;
  }
  assert(
    retained <= 100,
    `Compiler retained ${retained} schemas beyond the 100-entry limit`,
  );
});
