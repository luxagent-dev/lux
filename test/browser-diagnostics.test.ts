// Failure modes: raw customer text, tokens or URLs enter logs; invalid frames
// pass validation; quotas reset on another replica; ordinary tokens can read
// another user's reports; ingestion failure changes the user's operation.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { mkdir, writeFile } from "node:fs/promises";
import { migrate } from "../scripts/migrate.ts";
import { PostgresStore, database } from "../src/postgres.ts";
import { browserDiagnosticSchema } from "../src/browser-diagnostic-inputs.ts";
import { receiveBrowserDiagnostic } from "../src/browser-diagnostics.ts";
import { hostedAPI } from "../src/hosted-api.ts";
import { callCustomerTool } from "../src/customer-mcp.ts";

const report = {
  kind: "uncaught",
  errorType: "TypeError",
  reason: "undefined_property",
  view: "workspace",
  release: "local",
  frames: [{ file: "/_next/static/chunks/example.js", line: 12, column: 34 }],
};
test("browser reports contain only bounded diagnostic fields", () => {
  assert.deepEqual(browserDiagnosticSchema.parse(report), report);
  for (const invalid of [
    { ...report, message: "private text" },
    {
      ...report,
      frames: [
        {
          file: "https://user:secret@example.test/a?token=private",
          line: 1,
          column: 1,
        },
      ],
    },
    { ...report, frames: Array(11).fill(report.frames[0]) },
    { ...report, release: "customer-defined-release" },
    { ...report, view: "/?customer=private" },
  ])
    assert.equal(browserDiagnosticSchema.safeParse(invalid).success, false);
});

test(
  "browser reporting enforces persistent account and platform budgets",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_/);
    const admin = new Pool({ connectionString: url });
    const schema = `browser_logs_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    const isolated = new URL(url);
    isolated.searchParams.set("options", `-c search_path=${schema}`);
    process.env.DATABASE_URL = isolated.toString();
    process.env.APP_ORIGIN = "https://lux.test";
    const pool = database();
    const owner = "clerk:user_browser_test";
    const store = new PostgresStore(owner);
    const logs: any[] = [];
    t.mock.method(console, "error", (line: string) =>
      logs.push(JSON.parse(line)),
    );
    try {
      await migrate(pool);
      const agentStore = new PostgresStore("clerk:user_browser_agent");
      const access = {
        id: randomUUID(),
        owner: agentStore.owner,
        scopes: ["write"],
      };
      const response = await hostedAPI(
        new Request("https://lux.test/api/v1/diagnostics/browser", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(report),
        }),
        access.owner,
        access,
        agentStore,
      );
      assert.equal(response.status, 202);
      const tool = await callCustomerTool(
        "lux_post_diagnostics_browser",
        { body: report },
        access,
        undefined,
        (request, owner, token) => hostedAPI(request, owner, token, agentStore),
      );
      assert.equal(tool.isError, false, JSON.stringify(tool));
      assert.equal(
        JSON.parse(tool.content[0]!.text as string).result.accepted,
        true,
      );
      logs.length = 0;
      await receiveBrowserDiagnostic(report, store);
      assert.equal(logs[0].service, "lux-browser");
      assert.equal(logs[0].owner, owner);
      assert.deepEqual(logs[0].detail.frames, report.frames);
      for (let count = 1; count < 20; count++)
        await receiveBrowserDiagnostic(report, new PostgresStore(owner));
      await assert.rejects(receiveBrowserDiagnostic(report, store), /limit/i);
      assert.equal(logs.length, 20);
      await pool.query(
        "UPDATE lux_operational_limits SET daily_count=10000 WHERE owner='browser-logs'",
      );
      await assert.rejects(
        receiveBrowserDiagnostic(report, new PostgresStore("clerk:user_other")),
        /limit/i,
      );
      assert.equal(logs.length, 20);
      await mkdir("test-results/browser-diagnostics", { recursive: true });
      await writeFile(
        "test-results/browser-diagnostics/ingest.json",
        JSON.stringify(
          {
            paidCalls: 0,
            accepted: logs.length,
            accountQuotaRejected: true,
            platformQuotaRejected: true,
            example: logs[0],
          },
          null,
          2,
        ),
      );
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);
