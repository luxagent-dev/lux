// Failures: an address that is not a full URL, such as example.com, is reported
// as a Lux outage and logged as a server error instead of telling the customer
// what to type; one bad address in a list does the same; anyone can cause those
// errors by registering an application; a valid address stops working.
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { PostgresStore, database } from "../src/postgres.ts";
import { hostedAPI, failure } from "../src/hosted-api.ts";
import { customerRequest } from "../src/customer-requests.ts";
import { registerClient } from "../src/agent-oauth.ts";
import { auditStreamInput } from "../src/workspace-audit-inputs.ts";

const invalid = [
  "",
  "example.com",
  "not a url",
  "https://",
  "https://exa mple.com",
  "https://example.com:99999",
];
const advice = "Use a full address, such as https://example.com.";

test("applications and audit streams with an invalid address are refused", () => {
  for (const url of invalid) {
    assert.throws(
      () => registerClient({ redirect_uris: [url] }),
      { code: "invalid_client_metadata" },
      url,
    );
    const stream = auditStreamInput.safeParse({ url, secret: "s".repeat(32) });
    assert.equal(stream.error?.issues[0]?.message, advice);
  }
});

test(
  "a project with an invalid address is refused with advice",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async () => {
    const previousOrigin = process.env.APP_ORIGIN;
    const previousDatabase = process.env.DATABASE_URL;
    process.env.APP_ORIGIN = "https://lux.test";
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_[a-z0-9_]+$/);
    const admin = new Pool({ connectionString: url });
    const schema = `addresses_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    const isolated = new URL(url);
    isolated.searchParams.set("options", `-c search_path=${schema}`);
    process.env.DATABASE_URL = isolated.toString();
    const pool = new Pool({ connectionString: isolated.toString() });
    try {
      await migrate(pool);
      const owner = `clerk:addresses_${randomUUID()}`;
      const store = new PostgresStore(owner, pool);
      const access = {
        owner,
        id: "synthetic-addresses",
        scopes: ["read", "write", "run"],
      };
      const request = async (method: string, path: string, body: unknown) => {
        const response = await customerRequest(
          new Request(`https://lux.test/api/v1${path}`, {
            method,
            headers: {
              "content-type": "application/json",
              "idempotency-key": randomUUID(),
            },
            body: JSON.stringify(body),
          }),
          access,
          (q) => hostedAPI(q, owner, access, store),
          store,
        ).catch(failure);
        return {
          status: response.status,
          body: (await response.json()) as Record<string, any>,
        };
      };
      const project = await request("POST", "/projects", {
        origin: "https://shop.example.com/cart",
      });
      assert(project.status < 300, JSON.stringify(project.body));
      assert.equal(project.body.origin, "https://shop.example.com");

      const results = [];
      for (const origin of invalid)
        for (const [method, path, body] of [
          ["POST", "/projects", { origin }],
          ["PATCH", `/projects/${project.body.id}`, { origin }],
          ["POST", "/setup", { project: { origin } }],
          [
            "POST",
            "/projects",
            { origin: "https://example.com", references: [origin] },
          ],
        ] as const) {
          const { status, body: reply } = await request(method, path, body);
          results.push({
            request: `${method} ${path.replace(project.body.id, "{id}")}`,
            address: origin,
            status,
            error: reply.error,
          });
        }
      await mkdir("test-results", { recursive: true });
      await writeFile(
        "test-results/invalid-addresses.json",
        JSON.stringify(
          {
            command:
              "LUX_TEST_DATABASE_URL=<disposable database> node --import ./test/offline-openai.ts --test test/invalid-addresses.test.ts",
            serverErrors: results.filter((r) => r.status >= 500).length,
            results,
          },
          null,
          2,
        ) + "\n",
      );
      for (const result of results) {
        assert.equal(result.status, 400, JSON.stringify(result));
        assert(result.error.endsWith(advice), result.error);
      }
      const credentials = await request("POST", "/projects", {
        origin: "https://user:secret@example.com",
      });
      assert.equal(credentials.status, 400);
      assert.match(credentials.body.error, /without credentials/);
    } finally {
      await database().end();
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
      if (previousOrigin === undefined) delete process.env.APP_ORIGIN;
      else process.env.APP_ORIGIN = previousOrigin;
      if (previousDatabase === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previousDatabase;
    }
  },
);
