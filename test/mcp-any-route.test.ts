// lux_call lets an MCP client use an API action its tool list predates. It can
// fail by reaching a route the guide does not list, by accepting path tricks
// such as .. or an embedded query, by skipping the permission, idempotency or
// body checks the matching tool enforces, or by being missing from tools/list.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { authenticateCustomer, createToken } from "../src/customer-access.ts";
import { callCustomerTool, customerMCP } from "../src/customer-mcp.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { migrate } from "../scripts/migrate.ts";

test(
  "lux_call reaches any guide action with the matching tool's checks",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async () => {
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_[a-z0-9_]+$/);
    const schema = `any_route_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString: url });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const isolated = new URL(url);
    isolated.searchParams.set("options", `-c search_path=${schema}`);
    process.env.DATABASE_URL = isolated.toString();
    process.env.APP_ORIGIN = "https://lux.test";
    process.env.LUX_CSRF_SECRET = "any-route-secret";
    process.env.LUX_ENCRYPTION_KEY = Buffer.alloc(32, 1).toString("base64");
    const pool = database();
    await migrate(pool);
    const owner = `clerk:any_route_${randomUUID()}`;
    const store = new PostgresStore(owner);
    const connect = async (scopes: ("read" | "write")[]) => {
      const created = await createToken(store, {
        name: `Any route ${scopes.join(" ")}`,
        scopes,
        expiresInDays: 1,
      });
      return authenticateCustomer(
        new Request("https://lux.test/api/v1", {
          headers: { authorization: `Bearer ${created.token}` },
        }),
      );
    };
    const result = (response: Awaited<ReturnType<typeof callCustomerTool>>) =>
      JSON.parse((response.content[0] as { text: string }).text) as {
        status: number;
        result?: Record<string, unknown>;
        error?: string;
      };
    try {
      const writer = await connect(["read", "write"]);
      const reader = await connect(["read"]);
      const call = (args: Record<string, unknown>, access = writer) =>
        callCustomerTool("lux_call", args, access);

      // It is listed for every connection.
      for (const access of [writer, reader]) {
        const listed = await customerMCP(
          new Request("https://lux.test/mcp", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/list",
            }),
          }),
          access,
        );
        const tools = (await listed.json()).result.tools as { name: string }[];
        assert(tools.some((tool) => tool.name === "lux_call"));
      }

      // It creates, reads and edits a project like the specific tools.
      const created = result(
        await call({
          method: "POST",
          path: "/projects",
          idempotencyKey: randomUUID(),
          body: {
            name: "Docs",
            origin: "https://docs.example.test",
            notes: "Published sites use *.mintlify.app.",
          },
        }),
      );
      assert.equal(created.status, 201, JSON.stringify(created));
      const id = created.result!.id as string;
      const patched = result(
        await call({
          method: "PATCH",
          path: `/projects/${id}`,
          idempotencyKey: randomUUID(),
          body: { notes: "Published sites use *.mintlify.site." },
        }),
      );
      assert.equal(patched.status, 200, JSON.stringify(patched));
      const read = result(
        await call({ method: "GET", path: `/projects/${id}` }, reader),
      );
      assert.equal(read.result!.notes, "Published sites use *.mintlify.site.");
      assert.equal(read.result!.name, "Docs");
      const listed = result(
        await call({
          method: "POST",
          path: "/history/search",
          body: { kind: "project", pageSize: 5 },
        }),
      );
      assert.equal(listed.status, 200, JSON.stringify(listed));

      // Each refusal matches what the specific tool would do.
      const refusals: [string, Record<string, unknown>, number, RegExp][] = [
        [
          "unlisted route",
          { method: "GET", path: "/operator/secrets" },
          404,
          /No Lux action/,
        ],
        [
          "unlisted method",
          { method: "PUT", path: `/projects/${id}` },
          404,
          /No Lux action/,
        ],
        [
          "dot segment",
          { method: "GET", path: `/projects/../tokens` },
          404,
          /No Lux action/,
        ],
        [
          "embedded query",
          { method: "GET", path: `/projects/${id}?x=1` },
          404,
          /No Lux action/,
        ],
        [
          "bad path value",
          { method: "GET", path: "/projects/not-a-uuid" },
          400,
          /uuid|Invalid/i,
        ],
        [
          "missing key",
          { method: "PATCH", path: `/projects/${id}`, body: { notes: "x" } },
          400,
          /idempotencyKey/,
        ],
        [
          "bad body",
          {
            method: "PATCH",
            path: `/projects/${id}`,
            idempotencyKey: randomUUID(),
            body: { color: "red" },
          },
          400,
          /color|Unrecognized/i,
        ],
        [
          "unknown argument",
          { method: "GET", path: "/projects", extra: 1 },
          400,
          /extra|Unrecognized/i,
        ],
      ];
      const evidence: Record<string, unknown>[] = [];
      for (const [label, args, status, message] of refusals) {
        const response = result(await call(args));
        assert.equal(
          response.status,
          status,
          `${label}: ${JSON.stringify(response)}`,
        );
        assert.match(JSON.stringify(response), message, label);
        evidence.push({ label, status: response.status });
      }
      const denied = result(
        await call(
          {
            method: "PATCH",
            path: `/projects/${id}`,
            idempotencyKey: randomUUID(),
            body: { notes: "Read-only edit." },
          },
          reader,
        ),
      );
      assert.equal(denied.status, 403, JSON.stringify(denied));
      evidence.push({ label: "read-only token writes", status: denied.status });
      const after = result(
        await call({ method: "GET", path: `/projects/${id}` }),
      );
      assert.equal(after.result!.notes, "Published sites use *.mintlify.site.");

      await mkdir("test-results", { recursive: true });
      await writeFile(
        "test-results/mcp-any-route.json",
        `${JSON.stringify({ edited: after.result!.notes, refusals: evidence }, null, 2)}\n`,
      );
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);
