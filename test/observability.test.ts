// Distinct failures: exporter outages change work results; successful traffic
// floods storage; sensitive attributes/messages escape; concurrent runs share
// identity; failed spans are sampled away; shutdown hangs; bad config sends data;
// sampling keeps a query without its request, or splits a run between processes;
// a flush larger than one batch loses the rest while reporting it as accepted.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Telemetry } from "../src/observability.ts";

test("bounded OTLP export preserves run identity and failures without content", async () => {
  const requests: { body: string; authorization?: string }[] = [];
  let unavailable = false;
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    requests.push({
      body: Buffer.concat(parts).toString(),
      authorization: req.headers.authorization,
    });
    res.writeHead(unavailable ? 400 : 200, {
      "content-type": "application/json",
    });
    res.end("{}");
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as { port: number };
  const telemetry = new Telemetry({
    endpoint: `http://127.0.0.1:${address.port}/v1/traces`,
    token: "test-export-token",
    dataset: "lux-test",
    successSampleRate: 0,
    maxSpansPerMinute: 4,
  });
  const runIds = [randomUUID(), randomUUID()];
  try {
    await telemetry.observe(
      "run.state",
      { runId: runIds[0], state: "running" },
      async () => 42,
    );
    assert.equal(
      await telemetry.observe(
        "run.state",
        { runId: runIds[0] },
        async () => 42,
      ),
      42,
    );
    await Promise.all(
      runIds.map(async (runId) => {
        await assert.rejects(
          telemetry.observe(
            "worker.create",
            {
              runId,
              password: "private-password",
              sessionId: "unsafe?secret=private-token",
            } as any,
            async () => {
              await telemetry.observe("db.query", { runId }, async () => 1);
              throw new Error("private-error-content");
            },
          ),
          /private-error-content/,
        );
      }),
    );
    await telemetry.flush();
    const batch = requests.flatMap((r) =>
      JSON.parse(r.body).resourceSpans.flatMap((resource: any) =>
        resource.scopeSpans.flatMap((scope: any) => scope.spans),
      ),
    );
    assert.equal(batch.length, 2);
    assert.deepEqual(
      new Set(batch.map((span: any) => span.traceId)),
      new Set(runIds.map((id) => id.replaceAll("-", ""))),
    );
    assert(batch.every((span: any) => span.status.code === 2));
    assert(
      requests.every((r) => r.authorization === "Bearer test-export-token"),
    );
    const text = JSON.stringify(requests);
    for (const value of [
      "private-password",
      "private-token",
      "private-error-content",
    ])
      assert(!text.includes(value));
    unavailable = true;
    await assert.rejects(
      telemetry.observe("worker.destroy", { runId: runIds[0] }, async () => {
        throw new Error("original");
      }),
      /original/,
    );
    await telemetry.flush();
    assert.deepEqual(telemetry.status(), {
      state: "enabled",
      accepted: 3,
      // Successful steps, all left out at this sample rate.
      dropped: 4,
      exportFailed: 1,
    });
    assert.equal(requests.length, 2, "a rejected export must not loop");
    assert.equal(
      await telemetry.observe("dispatch", {}, async () => "still works"),
      "still works",
    );
    await mkdir("test-results/observability", { recursive: true });
    await writeFile(
      "test-results/observability/otlp.json",
      JSON.stringify(
        {
          passed: true,
          paidCalls: 0,
          runIds,
          spans: batch,
          rejectedExportRequests: 1,
        },
        null,
        2,
      ),
    );
  } finally {
    await telemetry.shutdown();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

// Failure mode: Axiom refuses every trace, for example after a token expires,
// and the status still looks healthy. Or traces are off because one of the three
// settings is missing, and the status does not say which.
test("telemetry is disabled without complete configuration and caps failed spans", async () => {
  const disabled = new Telemetry({
    endpoint: "https://example.test/v1/traces",
  });
  assert.deepEqual(disabled.status(), {
    state: "disabled",
    missing: ["AXIOM_TOKEN", "AXIOM_DATASET"],
    accepted: 0,
    dropped: 0,
    exportFailed: 0,
  });
  assert.deepEqual(new Telemetry().status().missing, [
    "LUX_OTLP_ENDPOINT",
    "AXIOM_TOKEN",
    "AXIOM_DATASET",
  ]);
  assert.equal(await disabled.observe("dispatch", {}, async () => 7), 7);
  await disabled.shutdown();
  const telemetry = new Telemetry({
    endpoint: "http://127.0.0.1:1/v1/traces",
    maxSpansPerMinute: 2,
    successSampleRate: 1,
  });
  try {
    for (let index = 0; index < 5; index++)
      await assert.rejects(
        telemetry.observe("dispatch", {}, async () => {
          throw Error("failure");
        }),
      );
    assert.equal(telemetry.status().accepted, 2);
    assert.equal(telemetry.status().dropped, 3);
  } finally {
    await telemetry.shutdown();
  }
});

test("sampling keeps whole traces and one flush delivers every accepted span", async () => {
  const spans: any[] = [];
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    for (const resource of JSON.parse(Buffer.concat(parts).toString())
      .resourceSpans)
      for (const scope of resource.scopeSpans) spans.push(...scope.spans);
    res.writeHead(200, { "content-type": "application/json" }).end("{}");
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const create = (successSampleRate: number) =>
    new Telemetry({
      endpoint: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1/traces`,
      successSampleRate,
    });
  const request = (telemetry: Telemetry, queries: number, runId?: string) =>
    telemetry.observe("http.request", { runId }, async () => {
      for (let index = 0; index < queries; index++)
        await telemetry.observe("db.query", {}, async () => 1);
    });
  const sampled = create(0.5);
  const otherProcess = create(0.5);
  const everything = create(1);
  try {
    // Two processes handle each run, as separate requests do in production.
    const runIds = Array.from({ length: 40 }, () => randomUUID());
    for (const runId of runIds) {
      await request(sampled, 2, runId);
      await request(otherProcess, 2, runId);
      await Promise.all([sampled.flush(), otherProcess.flush()]);
    }
    const sizes = runIds.map(
      (id) =>
        spans.filter((span) => span.traceId === id.replaceAll("-", "")).length,
    );
    assert.deepEqual([...new Set(sizes)].sort(), [0, 6]);

    spans.length = 0;
    await request(everything, 199);
    await everything.flush();
    assert.equal(everything.status().accepted, 200);
    assert.equal(spans.length, 200);

    await mkdir("test-results/observability", { recursive: true });
    await writeFile(
      "test-results/observability/trace-sampling.json",
      JSON.stringify(
        {
          command: "node --test test/observability.test.ts",
          spansPerRun: 6,
          exportedSpansByRun: sizes,
          largeFlush: { accepted: 200, received: spans.length },
        },
        null,
        2,
      ),
    );
  } finally {
    await Promise.all(
      [sampled, otherProcess, everything].map((item) => item.shutdown()),
    );
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
