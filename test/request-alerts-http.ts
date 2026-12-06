// Reproduce the alert through production Next, real PostgreSQL and the MCP
// client. Only log/trace export is local; no paid provider or worker is used.
// Failures: valid 4xx rejections alert, MCP's HTTP 200 hides a tool 5xx,
// returned errors before hostedAPI are unsearchable, or recovery stays failed.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { performanceDatabase } from "./performance-database.ts";
import { createHostedHTTPFixture } from "./hosted-http-fixture.ts";
import { PostgresStore } from "../src/postgres.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { digest } from "../src/secrets.ts";
import type { LogEvent } from "../src/operational-logs.ts";

const records: LogEvent[] = [];
const collector = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  records.push(...JSON.parse(Buffer.concat(chunks).toString()));
  response.writeHead(200, { "Content-Type": "application/json" }).end("{}");
}).listen(0, "127.0.0.1");
await once(collector, "listening");
const database = await performanceDatabase();
process.env.LUX_TEST_DATABASE_URL = database.url;
let app: Awaited<ReturnType<typeof createHostedHTTPFixture>> | undefined;
const client = new Client({ name: "request-alerts-fixture", version: "1" });
const checks: {
  action: string;
  status: number;
  requestId: string;
  errorLogs: number;
}[] = [];
try {
  app = await createHostedHTTPFixture({
    VERCEL: "",
    LUX_LOG_INGEST_ENDPOINT: `http://127.0.0.1:${(collector.address() as { port: number }).port}/logs`,
    AXIOM_LOG_TOKEN: "local-log-export-only",
    LUX_OTLP_ENDPOINT: "",
  });
  const owner = `clerk:user_token_journey_${randomUUID()}`;
  const store = new PostgresStore(owner, app.pool);
  const project = await store.insert(
    "project",
    projectSchema.parse({ origin: "https://alerts.example.test" }),
  );
  const agent = await store.insert(
    "agent",
    agentSchema.parse({ projectId: project.id, intervalMinutes: 0 }),
  );
  const bearer = `lux_${randomBytes(32).toString("base64url")}`;
  await app.pool.query(
    "INSERT INTO lux_customer_tokens(id,owner,name,token_hash,scopes,expires_at) VALUES($1,$2,'Alert fixture',$3,$4,now()+interval '1 hour')",
    [randomUUID(), owner, digest(bearer), ["read", "write", "cleanup"]],
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL(app.origin + "/mcp"), {
      requestInit: { headers: { authorization: `Bearer ${bearer}` } },
    }),
  );
  const verify = async (action: string, status: number, requestId: string) => {
    assert.match(requestId, /^[a-f0-9-]{36}$/);
    const until = Date.now() + 5000;
    while (
      !records.some(
        (record) =>
          record.requestId === requestId && record.message === "http.request",
      ) &&
      Date.now() < until
    )
      await new Promise((resolve) => setTimeout(resolve, 25));
    const matching = records.filter((record) => record.requestId === requestId);
    assert(matching.length, `${action}: request is searchable`);
    const outcome = matching.find(
      (record) => (record.detail as { status?: number })?.status === status,
    );
    assert(outcome, `${action}: operation status ${status} is logged`);
    assert.equal(
      outcome.level,
      status >= 500 ? "error" : status >= 400 ? "warn" : "info",
    );
    const errorLogs = matching.filter(
      (record) => record.level === "error",
    ).length;
    assert.equal(errorLogs > 0, status >= 500, action);
    checks.push({ action, status, requestId, errorLogs });
  };
  const http = async (
    path: string,
    expected: number,
    init: RequestInit = {},
    authenticated = true,
  ) => {
    const response = await fetch(app!.origin + path, {
      ...init,
      headers: {
        ...(authenticated ? { authorization: `Bearer ${bearer}` } : {}),
        ...init.headers,
      },
    });
    const body = await response.json();
    assert.equal(response.status, expected, JSON.stringify(body));
    await verify(
      `${init.method || "GET"} ${path}`,
      expected,
      response.headers.get("X-Lux-Request-Id")!,
    );
    return body;
  };
  const mcp = async (
    name: string,
    args: Record<string, unknown>,
    expected: number,
  ) => {
    const result = await client.callTool({ name, arguments: args });
    const content = result.content as { text: string }[];
    const body = JSON.parse(content[0]!.text);
    assert.equal(body.status, expected, JSON.stringify(body));
    assert.equal(result.isError, expected >= 400);
    await verify(name, expected, body.requestId || body.result?.requestId);
    return body;
  };
  await http(`/api/v1/projects/${project.id}`, 409, { method: "DELETE" });
  await mcp("lux_delete_projects_by_id", { id: project.id }, 409);
  await http(`/api/v1/projects/${randomUUID()}`, 404);
  await http("/api/v1/projects", 401, {}, false);
  // Malformed tool input fails before the domain API is called.
  await mcp("lux_delete_projects_by_id", { id: "invalid" }, 400);
  await http("/api/v1/operator/health", 403);
  assert.equal((await store.get("project", project.id)).id, project.id);
  assert.equal((await store.get("agent", agent.id)).id, agent.id);

  // Inject an unexpected database exception for both public transports.
  await app.pool
    .query(`CREATE FUNCTION reject_alert_fixture_insert() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'Injected unexpected write failure'; END; $$;
    CREATE TRIGGER reject_alert_fixture_insert BEFORE INSERT ON lux_records
    FOR EACH ROW EXECUTE FUNCTION reject_alert_fixture_insert()`);
  const create = { origin: "https://new-alerts.example.test" };
  await http("/api/v1/projects", 500, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": randomUUID(),
    },
    body: JSON.stringify(create),
  });
  await mcp(
    "lux_post_projects",
    { body: create, idempotencyKey: randomUUID() },
    500,
  );
  await app.pool.query(
    "DROP TRIGGER reject_alert_fixture_insert ON lux_records; DROP FUNCTION reject_alert_fixture_insert()",
  );
  // Missing-table errors retain the existing 503 migration response.
  await app.pool.query(
    "ALTER TABLE lux_records RENAME TO lux_records_unavailable",
  );
  await http(`/api/v1/projects/${project.id}`, 503);
  await mcp("lux_get_projects_by_id", { id: project.id }, 503);
  await app.pool.query(
    "ALTER TABLE lux_records_unavailable RENAME TO lux_records",
  );
  await http(`/api/v1/projects/${project.id}`, 200);

  await mkdir("test-results/request-alerts", { recursive: true });
  await writeFile(
    "test-results/request-alerts/http-receipt.json",
    JSON.stringify(
      {
        passed: true,
        command: "node test/request-alerts-http.ts",
        environment:
          "Production Next server, disposable PostgreSQL, real MCP HTTP client, local log collector",
        paidCalls: 0,
        alertRule: "error-level log or HTTP status >= 500",
        checks,
        logs: records.filter((record) =>
          checks.some((check) => check.requestId === record.requestId),
        ),
      },
      null,
      2,
    ) + "\n",
  );
  console.log(
    "Request alert HTTP and MCP receipt: test-results/request-alerts/http-receipt.json",
  );
} finally {
  await client.close();
  await app?.close();
  await database.close();
  await new Promise<void>((resolve) => collector.close(() => resolve()));
}
