// Failures this guards against: another workspace reading a run's records;
// filters that combine wrongly or ignore case; a record marked as linked to a
// finding that does not cite it; pages that repeat or skip records; web
// addresses that leak query strings; and the local server, hosted API and MCP
// tool disagreeing about the same run.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { findingFeatureFixture } from "./finding-feature-fixture.ts";
import { callCustomerTool } from "../src/customer-mcp.ts";
import { hostedAPI, csrf, failure } from "../src/hosted-api.ts";
import { PostgresStore, database } from "../src/postgres.ts";
import type { RunLogPage } from "../src/run-logs.ts";

const app = await findingFeatureFixture();
process.env.DATABASE_URL = app.databaseUrl;
const mcpPool = database();
const output = "test-results/run-logs";
await mkdir(output, { recursive: true });
try {
  const finding = app.findings[0]!;
  const runId = finding.runId;
  const linked = finding.evidenceIds[0]!;
  const records = [
    [
      "browser",
      { action: "navigate" },
      { url: "https://fieldwork.example/checkout?token=secret#pay" },
    ],
    [
      "browser",
      { action: "click" },
      { url: "https://fieldwork.example/checkout", targetLabel: "Place order" },
    ],
    [
      "browser_network",
      { method: "GET" },
      { url: "https://fieldwork.example/api/cart", status: 200 },
    ],
    [
      "browser_network",
      { method: "POST" },
      { url: "https://fieldwork.example/api/Orders", status: 500 },
    ],
    [
      "browser_network",
      { method: "GET" },
      { url: "https://cdn.example.net/app.js", status: 304 },
    ],
    [
      "http",
      { method: "GET" },
      { url: "https://fieldwork.example/missing", status: 404 },
    ],
    [
      "agent_report",
      { action: "Agent reproduction" },
      { url: "https://fieldwork.example/checkout" },
    ],
  ] as const;
  for (const [kind, action, observation] of records) {
    const saved = app.localStore.insert("evidence", {
      runId,
      phase: "explore",
      kind,
      contextId: runId,
      action,
      observation,
    });
    await app.pool.query(
      "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'evidence',$2,$3)",
      [app.owner, saved.id, JSON.stringify(saved)],
    );
  }
  const trace = app.localStore.insert("evidence", {
    runId,
    phase: "explore",
    kind: "trace",
    contextId: runId,
    action: { action: "Agent message" },
    observation: {},
    trace: {
      name: "Agent message",
      type: "message",
      source: "fixture",
      spanId: "a".repeat(16),
      traceId: "b".repeat(32),
      status: "completed",
      preview: "Checkout rejected the order.",
    },
  } as never);
  await app.pool.query(
    "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'evidence',$2,$3)",
    [app.owner, trace.id, JSON.stringify(trace)],
  );
  const hosted = async (query = "", account = app.owner) => {
    const response = await hostedAPI(
      new Request(`${app.origin}/api/v1/runs/${runId}/logs${query}`, {
        headers: { origin: app.origin, "x-lux-csrf": csrf(account) },
      }),
      account,
      { id: "read", owner: account, scopes: ["read"] },
      new PostgresStore(account, app.pool),
    ).catch(failure);
    return {
      status: response.status,
      body: (await response.json()) as RunLogPage,
    };
  };
  const local = async (query = "") => {
    const response = await fetch(
      `${app.origin}/api/runs/${runId}/logs${query}`,
    );
    return {
      status: response.status,
      body: (await response.json()) as RunLogPage,
    };
  };
  const mcp = async (query?: Record<string, unknown>) => {
    const result = await callCustomerTool(
      "lux_get_runs_by_id_logs",
      { id: runId, ...(query ? { query } : {}) },
      { id: "fixture", owner: app.owner, scopes: ["read"] },
      undefined,
      hostedAPI,
    );
    assert.equal(result.isError, false, JSON.stringify(result.content));
    const text = result.content.find((item) => item.type === "text") as {
      text: string;
    };
    const parsed = JSON.parse(text.text);
    return (parsed.result ?? parsed) as RunLogPage;
  };

  // The whole run, oldest first, with what each record is.
  const all = await hosted();
  assert.equal(all.status, 200);
  assert.equal(all.body.total, 9);
  assert.equal(all.body.matched, 9);
  assert.equal(all.body.nextCursor, null);
  assert.deepEqual(
    all.body.logs.map((log) => log.type),
    [
      "http",
      "page",
      "page",
      "network",
      "network",
      "network",
      "http",
      "report",
      "agent",
    ],
  );
  assert.deepEqual(all.body.counts, {
    type: { page: 2, network: 3, http: 2, agent: 1, report: 1 },
    status: { "2xx": 1, "3xx": 1, "4xx": 2, "5xx": 1 },
    method: { GET: 3, POST: 2 },
    host: { "fieldwork.example": 7, "cdn.example.net": 1 },
    linked: 1,
  });
  // Query strings and fragments can carry tokens. They are never returned.
  assert(!JSON.stringify(all.body).includes("secret"));
  const navigate = all.body.logs[1]!;
  assert.deepEqual(
    { verb: navigate.verb, host: navigate.host, path: navigate.path },
    { verb: "Navigate", host: "fieldwork.example", path: "/checkout" },
  );
  assert.equal(all.body.logs[2]!.target, "Place order");
  // Only the record the finding cites is linked, and it names that finding.
  assert.deepEqual(
    all.body.logs.filter((log) => log.findingIds.length).map((log) => log.id),
    [linked],
  );

  // Filters narrow together. Search ignores case and reads the address,
  // the action and the saved text.
  const ids = (page: { body: RunLogPage }) =>
    page.body.logs.map((log) =>
      `${log.verb} ${log.path || ""} ${log.status ?? ""}`.trim(),
    );
  assert.deepEqual(ids(await hosted("?status=4xx,5xx")), [
    "POST /checkout 422",
    "POST /api/Orders 500",
    "GET /missing 404",
  ]);
  assert.deepEqual(ids(await hosted("?type=network&status=5xx")), [
    "POST /api/Orders 500",
  ]);
  assert.deepEqual(ids(await hosted("?search=ORDERS")), [
    "POST /api/Orders 500",
  ]);
  assert.deepEqual(ids(await hosted("?search=place%20order")), [
    "Click /checkout",
  ]);
  assert.deepEqual(ids(await hosted("?search=rejected%20the%20order")), [
    "Agent message",
  ]);
  assert.deepEqual(ids(await hosted("?host=cdn.example.net")), [
    "GET /app.js 304",
  ]);
  assert.deepEqual(ids(await hosted("?method=POST&type=network")), [
    "POST /api/Orders 500",
  ]);
  assert.deepEqual(ids(await hosted(`?findingId=${finding.id}`)), [
    "POST /checkout 422",
  ]);
  assert.deepEqual(ids(await hosted("?linked=true")), ["POST /checkout 422"]);
  const none = await hosted("?search=nothing-matches-this");
  assert.equal(none.body.matched, 0);
  assert.equal(none.body.total, 9);
  // Counts describe the run, so a filter never hides what else is there.
  assert.deepEqual(none.body.counts, all.body.counts);

  // The timeline spans the whole run and counts only what matches, so the
  // chart can show where failures and cited records fall.
  const sum = (
    page: { body: RunLogPage },
    key: "count" | "failed" | "linked",
  ) => page.body.timeline!.bins.reduce((total, bin) => total + bin[key], 0);
  assert.equal(all.body.timeline!.bins.length, 48);
  assert.equal(all.body.timeline!.from, all.body.logs[0]!.at);
  assert.equal(all.body.timeline!.to, all.body.logs.at(-1)!.at);
  assert.deepEqual(
    [sum(all, "count"), sum(all, "failed"), sum(all, "linked")],
    [9, 3, 1],
  );
  const failedOnly = await hosted("?status=5xx");
  assert.equal(sum(failedOnly, "count"), 1);
  assert.equal(failedOnly.body.timeline!.from, all.body.timeline!.from);
  assert.equal(none.body.timeline!.bins.length, 48);
  assert.equal(sum(none, "count"), 0);

  // Pages neither repeat nor skip, and a stale cursor is refused.
  const seen: string[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const page = await hosted(`?limit=4${cursor ? `&cursor=${cursor}` : ""}`);
    assert.equal(page.body.matched, 9);
    assert(page.body.logs.length <= 4);
    seen.push(...page.body.logs.map((log) => log.id));
    cursor = page.body.nextCursor;
    assert(++pages <= 3);
  } while (cursor);
  assert.deepEqual(
    seen,
    all.body.logs.map((log) => log.id),
  );
  assert.equal(
    (await hosted("?cursor=00000000-0000-4000-8000-000000000000")).status,
    400,
  );
  for (const bad of [
    "?limit=0",
    "?limit=201",
    "?type=everything",
    "?status=teapot",
    "?unknown=1",
    "?findingId=nope",
  ])
    assert.equal((await hosted(bad)).status, 400, bad);

  // Another workspace cannot tell that the run exists.
  assert.equal((await hosted("", "clerk:user_other")).status, 404);

  // The local server and the MCP tool give the same answer as the hosted API.
  for (const query of [
    "",
    "?status=4xx,5xx&type=network,http",
    "?search=orders",
    "?limit=4",
  ]) {
    const [a, b] = [await hosted(query), await local(query)];
    assert.equal(b.status, 200, query);
    const shape = (page: RunLogPage) => ({
      ...page,
      nextCursor: Boolean(page.nextCursor),
      logs: page.logs.map((log) => ({ ...log, id: "", at: "" })),
    });
    assert.deepEqual(shape(b.body), shape(a.body), `local ${query}`);
  }
  assert.deepEqual(
    await mcp({ status: ["4xx", "5xx"], type: ["network", "http"], limit: 50 }),
    (await hosted("?status=4xx,5xx&type=network,http&limit=50")).body,
  );
  assert.deepEqual(await mcp(), all.body);

  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        passed: true,
        command: "node test/run-logs-api.ts",
        data: "Nine synthetic records on one run in PostgreSQL and the local store. No providers or production services.",
        checks: [
          "record types, counts and linked findings",
          "query strings and fragments withheld",
          "combined filters and case-insensitive search",
          "timeline spans the run and counts only matching records",
          "pages without repeats or gaps; stale cursor refused",
          "invalid filters refused",
          "another workspace denied",
          "local server, hosted API and MCP tool agree",
        ],
        sample: (await hosted("?status=4xx,5xx")).body,
      },
      null,
      2,
    ),
  );
} finally {
  await mcpPool.end();
  await app.close();
}
