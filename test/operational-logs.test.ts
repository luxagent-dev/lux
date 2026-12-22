// Failure modes: concurrent contexts mix tenants/runs; secrets or payloads enter
// logs; errors lose stacks; logging crashes work; unbounded queues/retries/costs;
// an ingest outage is hidden; operator access leaks through ordinary read tokens;
// query injection, unbounded scans, or an upstream error looks like empty results.
import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { OperationalLogger, withLogContext } from "../src/operational-logs.ts";
import {
  searchOperationalLogs,
  logSearchSchema,
} from "../src/operator-logs.ts";

test("structured logs correlate concurrent work, redact content and bound loss", async () => {
  const lines: string[] = [];
  let now = Date.now();
  const logger = new OperationalLogger({
    write: (line) => lines.push(line),
    now: () => now,
    maxEventsPerMinute: 4,
  });
  process.env.LUX_TARGET_LOG_TEST = "sensitive-environment-value";
  const ids = [randomUUID(), randomUUID()];
  try {
    await Promise.all(
      ids.map((runId) =>
        withLogContext({ runId }, async () => {
          await Promise.resolve();
          logger.emit("info", "Run started", {
            body: "private-body",
            prompt: "private-prompt",
            token: "private-token",
          });
          logger.emit(
            "error",
            "Worker failed",
            new Error(
              "GET https://user:pass@example.test/?session=private-session Bearer private-bearer sensitive-environment-value",
            ),
          );
        }),
      ),
    );
    logger.emit("error", "Over limit");
    assert.equal(logger.status().dropped, 1);
    now += 60001;
    logger.emit("info", "Next window");
    const records = lines.map((line) => JSON.parse(line));
    assert.equal(records.filter((r) => r.message === "Run started").length, 2);
    assert.deepEqual(
      new Set(
        records
          .filter((r) => r.message === "Worker failed")
          .map((r) => r.runId),
      ),
      new Set(ids),
    );
    assert(
      records
        .filter((r) => r.error)
        .every((r) => r.error.stack.includes("operational-logs.test.ts")),
    );
    assert(records.some((r) => r.event === "logs.dropped" && r.dropped === 1));
    for (const secret of [
      "private-body",
      "private-prompt",
      "private-token",
      "private-session",
      "private-bearer",
      "sensitive-environment-value",
      "user:pass",
    ])
      assert(!lines.join("").includes(secret), secret);
    const cyclic: any = {};
    cyclic.self = cyclic;
    logger.emit("warn", "Cyclic detail", cyclic);
    assert.doesNotThrow(() =>
      new OperationalLogger({
        write: () => {
          throw Error("pipe closed");
        },
      }).emit("error", "Still runs"),
    );
    await mkdir("test-results/owner-logs", { recursive: true });
    await writeFile(
      "test-results/owner-logs/logging.json",
      JSON.stringify({ passed: true, paidCalls: 0, records }, null, 2),
    );
  } finally {
    delete process.env.LUX_TARGET_LOG_TEST;
  }
});

// Routine traffic must leave event, byte, and forwarding-queue capacity for
// errors. Error floods must still obey the original hard ceilings; zero means
// no output, including loss summaries after the clock advances.
test("warnings outlast routine lines, and a loss says what was lost", () => {
  let now = Date.now();
  const lines: string[] = [];
  const logger = new OperationalLogger({
    write: (line) => lines.push(line),
    now: () => now,
    maxEventsPerMinute: 10,
  });
  for (let i = 0; i < 20; i++) logger.emit("info", "Routine");
  logger.emit("warn", "A customer was refused");
  assert.equal(JSON.parse(lines.at(-1)!).message, "A customer was refused");
  logger.emit("warn", "Lost warning");
  logger.emit("error", "Failure");
  assert.equal(JSON.parse(lines.at(-1)!).message, "Failure");
  assert.equal(lines.length, 10);
  now += 60001;
  logger.emit("info", "Next window");
  const summary = lines
    .map((line) => JSON.parse(line))
    .find((line) => line.event === "logs.dropped");
  assert.equal(summary.dropped, 13);
  assert.deepEqual(summary.detail, {
    dropped: 13,
    levels: { info: 12, warn: 1 },
  });
});

test("errors retain reserved capacity without increasing the hard limits", async () => {
  let now = Date.now();
  const lines: string[] = [];
  const batches: any[] = [];
  const logger = new OperationalLogger({
    write: (line) => lines.push(line),
    now: () => now,
    maxEventsPerMinute: 10,
  });
  logger.forward(async (events) => {
    batches.push(...events);
  });
  for (let i = 0; i < 20; i++) logger.emit("info", "Routine");
  logger.emit("error", "Important failure", new Error("Root cause"));
  assert(
    lines.some((line) => JSON.parse(line).message === "Important failure"),
  );
  for (let i = 0; i < 20; i++) logger.emit("error", "Failure flood");
  assert.equal(lines.length, 10);
  await logger.flush();
  assert(batches.some((event) => event.message === "Important failure"));
  await logger.close();
  const byteLines: string[] = [];
  const byteLogger = new OperationalLogger({
    write: (line) => byteLines.push(line),
    maxBytesPerMinute: 4000,
  });
  byteLogger.emit("info", "Routine", { value: "x".repeat(2700) });
  byteLogger.emit("error", "Failure within reserved bytes");
  assert(byteLines.some((line) => JSON.parse(line).level === "error"));
  assert(
    byteLines.reduce((size, line) => size + Buffer.byteLength(line), 0) <= 4000,
  );
  const queued: any[] = [];
  const queueLogger = new OperationalLogger({
    write: () => {},
    maxBytesPerMinute: 1048576,
  });
  queueLogger.forward(async (events) => {
    queued.push(...events);
  });
  for (let i = 0; i < 300; i++) queueLogger.emit("info", "Routine");
  queueLogger.emit("error", "Failure after routine queue fills");
  await queueLogger.close();
  assert(
    queued.some(
      (event) => event.message === "Failure after routine queue fills",
    ),
  );
  assert(queued.length <= 256);
  const disabled = new OperationalLogger({
    write: () => assert.fail("Logging disabled"),
    now: () => now,
    maxEventsPerMinute: 0,
  });
  disabled.emit("error", "First");
  now += 60001;
  disabled.emit("error", "Second");
});

test("direct log shipping uses bounded batches and never retries a failed export", async () => {
  process.env.LUX_LOG_PROJECT_ID = "prj_directLogTest";
  const batches: any[] = [];
  let fail = false;
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    batches.push(JSON.parse(Buffer.concat(parts).toString()));
    res.writeHead(fail ? 503 : 200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({ ingested: fail ? 0 : batches.at(-1).length, failed: 0 }),
    );
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const logger = new OperationalLogger({
    endpoint: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1/ingest/logs`,
    token: "test-token",
    write: () => {},
    maxEventsPerMinute: 1000,
  });
  try {
    for (let n = 0; n < 300; n++) logger.emit("info", "Event", { n });
    await logger.flush();
    assert(batches.every((b) => b.length <= 32));
    assert.equal(batches.flat().length, 204);
    assert(
      batches.flat().every((event) => event.projectId === "prj_directLogTest"),
    );
    assert.equal(logger.status().dropped, 96);
    fail = true;
    logger.emit("error", "Failure during outage");
    await logger.flush();
    assert.equal(logger.status().exportFailed, 1);
    const count = batches.length;
    await logger.flush();
    assert.equal(batches.length, count);
    assert.equal(
      new OperationalLogger({
        endpoint: "http://example.test/logs",
        token: "x",
        write: () => {},
      }).status().state,
      "invalid",
    );
  } finally {
    delete process.env.LUX_LOG_PROJECT_ID;
    await logger.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

// Failure modes: a period with no saved logs is reported as an outage; a real
// failure hides whether the search was too slow, too large or refused; one run
// cannot be followed across a week; an unbounded window runs a costly query.
test("log search uses bounded generated queries and reports partial/upstream failures", async (t) => {
  const calls: any[] = [];
  let unavailable = false,
    rejected = 0,
    answer: (() => Response) | undefined;
  process.env.LUX_LOG_PROJECT_ID = "prj_testLux";
  process.env.AXIOM_QUERY_TOKEN = "query-only-test-token";
  process.env.LUX_AXIOM_DATASET = "vercel";
  t.mock.method(globalThis, "fetch", async (url: string, options: any) => {
    if (answer) return answer();
    if (rejected) return new Response("private upstream", { status: rejected });
    if (unavailable) return new Response("private upstream", { status: 503 });
    calls.push({ url, body: JSON.parse(options.body) });
    return Response.json({
      status: { isPartial: true },
      tables: [
        {
          fields: [{ name: "message" }, { name: "runId" }],
          columns: [["Worker failed"], ["run-1"]],
        },
      ],
    });
  });
  try {
    const result = await searchOperationalLogs({
      text: "x' | delete",
      limit: 20,
    });
    assert.equal(result.partial, true);
    assert.equal(result.events[0]?.message, "Worker failed");
    assert(calls[0].body.apl.includes("take 20"));
    assert(calls[0].body.apl.includes(JSON.stringify("x' | delete")));
    assert(
      Date.parse(calls[0].body.endTime) - Date.parse(calls[0].body.startTime) <=
        7 * 86400000,
    );
    const week = await searchOperationalLogs({
      start: "2026-01-01T00:00:00Z",
      end: "2026-01-08T00:00:00Z",
    });
    assert.equal(week.events.length, 1);
    // Axiom sends no tables for a period without logs.
    for (const tables of [undefined, null]) {
      answer = () => Response.json({ status: { isPartial: false }, tables });
      const empty = await searchOperationalLogs({});
      assert.deepEqual(empty.events, []);
      assert.equal(empty.partial, false);
    }
    // An answer that is not a query result is still a failure.
    answer = () => Response.json({ message: "private upstream" });
    await assert.rejects(searchOperationalLogs({}), /Lux could not read/);
    answer = () => new Response("x".repeat(2097153));
    await assert.rejects(searchOperationalLogs({}), /too large.*lower limit/);
    answer = () => {
      throw new DOMException("Timed out", "TimeoutError");
    };
    await assert.rejects(searchOperationalLogs({}), /15 seconds.*shorter/);
    answer = undefined;
    assert.throws(() => logSearchSchema.parse({ apl: "anything" }));
    assert.throws(() => logSearchSchema.parse({ limit: 10001 }));
    await assert.rejects(
      searchOperationalLogs({
        start: "2026-01-01T00:00:00Z",
        end: "2026-02-01T00:00:00Z",
      }),
      /7 days/,
    );
    // A rejected token names what the replacement must read and when it applies.
    for (rejected of [401, 403])
      await assert.rejects(
        searchOperationalLogs({}),
        /Advanced API token.*vercel and lux-synthetics.*release/,
      );
    rejected = 0;
    unavailable = true;
    await assert.rejects(searchOperationalLogs({}), /Axiom returned 503/);
  } finally {
    delete process.env.AXIOM_QUERY_TOKEN;
    delete process.env.LUX_AXIOM_DATASET;
  }
});
