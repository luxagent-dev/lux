import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { PostgresStore } from "../src/postgres.ts";
import { hostedAPI, csrf } from "../src/hosted-api.ts";
import { requiredScope } from "../src/customer-access.ts";
import { mcpOperations, callCustomerTool } from "../src/customer-mcp.ts";

test(
  "bounded history remains stable during inserts and isolates accounts",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async () => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_/);
    const pool = new Pool({ connectionString: url.toString() });
    const schema = `history_${randomUUID().replaceAll("-", "")}`;
    await pool.query(`CREATE SCHEMA ${schema}`);
    url.searchParams.set("options", `-c search_path=${schema}`);
    const isolated = new Pool({ connectionString: url.toString() });
    process.env.LUX_CSRF_SECRET = "history-test-only";
    process.env.APP_ORIGIN = "https://lux.test";
    process.env.LUX_TEST_TRANSPORT = "1";
    const owner = "test:history",
      store = new PostgresStore(owner, isolated);
    const access = { id: "history-reader", owner, scopes: ["read"] };
    try {
      await migrate(isolated);
      const query = async (body: unknown, selected = store) => {
        const response = await hostedAPI(
          new Request("https://lux.test/api/history/search", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              origin: "https://lux.test",
              "x-lux-csrf": csrf(selected.owner),
            },
            body: JSON.stringify(body),
          }),
          selected.owner,
          { ...access, owner: selected.owner },
          selected,
        );
        assert.equal(response.status, 200);
        return response.json();
      };
      assert.equal(requiredScope("POST", "/history/search"), "read");
      assert.equal(requiredScope("POST", "/api/history/search"), "read");
      assert.deepEqual((await query({ kind: "run" })).items, []);
      const ids: string[] = [];
      for (let index = 0; index < 137; index++) ids.push(randomUUID());
      await isolated.query(
        `INSERT INTO lux_records(owner,kind,id,data)
      SELECT $1,'run',id,jsonb_build_object('id',id,'agentId',$3::text,'state','completed','createdAt',now(),'actions',0,'snapshot',jsonb_build_object('project',jsonb_build_object('id',$4::text),'agent',jsonb_build_object('name','History agent')),'privatePayload',repeat('x',10000)) FROM unnest($2::uuid[]) id`,
        [owner, ids, randomUUID(), randomUUID()],
      );
      let page = await query({ kind: "run", pageSize: 17 });
      const seen = page.items.map((row: { id: string }) => row.id);
      assert(page.nextCursor);
      const firstBytes = Buffer.byteLength(JSON.stringify(page));
      assert(firstBytes < 16000);
      assert(!JSON.stringify(page).includes("privatePayload"));
      const latest = randomUUID();
      await isolated.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
        [owner, latest, JSON.stringify({ id: latest, state: "queued" })],
      );
      const second = await query({
        kind: "run",
        pageSize: 17,
        cursor: page.nextCursor,
      });
      const restored = await query({
        kind: "run",
        pageSize: 17,
        cursor: second.previousCursor,
      });
      assert.deepEqual(restored.items, page.items);
      assert.equal(restored.previousCursor, null);
      while (page.nextCursor) {
        page = await query({
          kind: "run",
          pageSize: 17,
          cursor: page.nextCursor,
        });
        seen.push(...page.items.map((row: { id: string }) => row.id));
      }
      assert.equal(new Set(seen).size, 137);
      assert.deepEqual(new Set(seen), new Set(ids));
      assert.equal(
        (await query({ kind: "run", pageSize: 1 })).items[0].id,
        latest,
      );
      assert.deepEqual(
        (
          await query(
            { kind: "run" },
            new PostgresStore("test:other", isolated),
          )
        ).items,
        [],
      );
      await assert.rejects(query({ kind: "run", pageSize: 101 }));
      await assert.rejects(query({ kind: "run", cursor: "invalid" }));
      const operation = mcpOperations.find(
        (item) => item.path === "/history/search",
      )!;
      assert(operation);
      assert.equal(operation.tool.annotations.readOnlyHint, true);
      const mcp = await callCustomerTool(
        operation.tool.name,
        { body: { kind: "run", pageSize: 1 } },
        access,
        undefined,
        async (request, account, grant) =>
          hostedAPI(request, account, grant, store),
      );
      assert(!mcp.isError);
      const mcpPage = JSON.parse(
        mcp.content.find((item) => item.type === "text")!.text,
      ).result;
      assert(mcpPage.nextCursor);
      const mcpNext = await callCustomerTool(
        operation.tool.name,
        { body: { kind: "run", pageSize: 1, cursor: mcpPage.nextCursor } },
        access,
        undefined,
        async (request, account, grant) =>
          hostedAPI(request, account, grant, store),
      );
      assert(!mcpNext.isError);
      const mcpNextPage = JSON.parse(
        mcpNext.content.find((item) => item.type === "text")!.text,
      ).result;
      assert.notEqual(mcpPage.items[0].id, mcpNextPage.items[0].id);
      assert(mcpNextPage.previousCursor);
      await isolated.query(
        `INSERT INTO lux_records(owner,kind,id,data)
        SELECT $1,'run',gen_random_uuid(),jsonb_build_object('id',gen_random_uuid(),'state','completed','privatePayload',repeat('x',1000)) FROM generate_series(1,10000)`,
        [owner],
      );
      const started = performance.now();
      const large = await query({ kind: "run", pageSize: 100 });
      const historyMs = performance.now() - started;
      const largeBytes = Buffer.byteLength(JSON.stringify(large));
      assert.equal(large.items.length, 100);
      assert(large.nextCursor);
      assert(largeBytes < 384 * 1024);
      const plan = (
        await isolated.query(
          "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT sequence FROM lux_records WHERE owner=$1 AND kind='run' ORDER BY sequence DESC LIMIT 101",
          [owner],
        )
      ).rows[0];
      await mkdir("test-results/readiness-f03-history", { recursive: true });
      await writeFile(
        "test-results/readiness-f03-history/receipt.json",
        JSON.stringify(
          {
            passed: true,
            records: 10138,
            largePageBytes: largeBytes,
            largePageMs: historyMs,
            queryPlan: plan,
            concurrentInsertExcluded: true,
            tenantIsolation: true,
            firstPageBytes: firstBytes,
            api: true,
            mcp: true,
          },
          null,
          2,
        ),
      );
    } finally {
      await isolated.end();
      await pool.query(`DROP SCHEMA ${schema} CASCADE`);
      await pool.end();
    }
  },
);
