// Distinct failures: exporter outages change work results; successful traffic
// floods storage; sensitive attributes/messages escape; concurrent runs share
// identity; failed spans are sampled away; shutdown hangs; bad config sends data.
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

test("telemetry is disabled without complete configuration and caps failed spans", async () => {
  const disabled = new Telemetry({
    endpoint: "https://example.test/v1/traces",
  });
  assert.equal(disabled.status().state, "disabled");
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
