// Failure modes: a thrown 4xx pages; a returned 4xx marks a server span failed;
// a typed 5xx or provider 502 is silenced; unknown exceptions claim a forged
// client status; database errors disagree across layers; background failures
// are demoted; classification depends on whether trace export is configured.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import * as z from "zod";
import { Telemetry } from "../src/observability.ts";
import { UserError } from "../src/domain.ts";
import { failure } from "../src/hosted-api.ts";
import { OpenAIKeyError } from "../src/account-openai.ts";
import { DatabaseMigrationError } from "../src/schema.ts";
import type { LogEvent } from "../src/operational-logs.ts";

test("request logs, server spans and responses agree on 4xx and 5xx", async (t) => {
  const records: LogEvent[] = [];
  for (const method of ["log", "warn", "error"] as const)
    t.mock.method(console, method, (line: string) =>
      records.push(JSON.parse(line)),
    );
  const spans: any[] = [];
  const collector = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const batch = JSON.parse(Buffer.concat(chunks).toString());
    for (const resource of batch.resourceSpans)
      for (const scope of resource.scopeSpans) spans.push(...scope.spans);
    response.writeHead(200, { "Content-Type": "application/json" }).end("{}");
  }).listen(0, "127.0.0.1");
  await once(collector, "listening");
  const telemetry = new Telemetry({
    endpoint: `http://127.0.0.1:${(collector.address() as { port: number }).port}/v1/traces`,
    successSampleRate: 1,
  });
  const cases = [
    ...[400, 401, 403, 404, 409, 422, 429, 500, 502, 503].map((status) => ({
      error: new UserError("Request refused.", status),
      status,
    })),
    { error: z.string().safeParse(1).error!, status: 400 },
    { error: new DatabaseMigrationError(), status: 503 },
    { error: { code: "42P01" }, status: 503 },
    { error: new Error("Unexpected failure"), status: 500 },
    {
      error: Object.assign(new Error("Forged status"), { status: 403 }),
      status: 500,
    },
    { error: new UserError("Invalid error status", 200), status: 500 },
    {
      error: new OpenAIKeyError(
        "openai_provider_unavailable",
        "OpenAI could not complete the request. Try again later.",
        502,
      ),
      status: 502,
    },
  ];
  const expected: { id: string; status: number }[] = [];
  try {
    for (const tracer of [new Telemetry(), telemetry]) {
      for (const { error, status } of cases) {
        const id = randomUUID();
        await assert.rejects(
          tracer.observe("api.request", { requestId: id }, async () => {
            throw error;
          }),
          (caught) => caught === error,
        );
        const record = records.find((item) => item.requestId === id)!;
        assert(record);
        assert.equal(record.level, status >= 500 ? "error" : "warn");
        assert.equal((record.detail as { status: number }).status, status);
        const before = records.length;
        const response = failure(error);
        assert.equal(response.status, status);
        if (status >= 500)
          assert(
            records.slice(before).some((item) => item.level === "error"),
            "Every 5xx, including provider outages, is logged",
          );
        if (tracer === telemetry) expected.push({ id, status });
      }
      for (const status of [200, 400, 403, 409, 429, 500, 502, 503]) {
        const id = randomUUID();
        const response = Response.json({ example: true }, { status });
        assert.equal(
          await tracer.observe(
            "api.request",
            { requestId: id },
            async () => response,
          ),
          response,
        );
        assert.equal(
          records.find((item) => item.requestId === id)!.level,
          status >= 500 ? "error" : status >= 400 ? "warn" : "info",
        );
        if (tracer === telemetry) expected.push({ id, status });
      }
    }
    await telemetry.flush();
    for (const { id, status } of expected) {
      const span = spans.find((item) =>
        item.attributes.some(
          (attribute: any) =>
            attribute.key === "lux.request.id" &&
            attribute.value.stringValue === id,
        ),
      );
      assert(span, id);
      assert.equal(span.status?.code === 2, status >= 500, id);
      assert(
        span.attributes.some(
          (attribute: any) =>
            attribute.key === "http.response.status_code" &&
            Number(attribute.value.intValue) === status,
        ),
      );
    }
    // A background cleanup failure is still actionable, even if its cause is
    // a domain rejection. HTTP classification applies at request boundaries.
    const id = randomUUID();
    await assert.rejects(
      telemetry.observe("worker.destroy", { requestId: id }, async () => {
        throw new UserError("Cleanup refused", 409);
      }),
    );
    assert.equal(records.find((item) => item.requestId === id)!.level, "error");
    for (const state of ["failed", "blocked"]) {
      const id = randomUUID();
      await telemetry.observe(
        "run.state",
        { requestId: id, state },
        async () => undefined,
      );
      assert.equal(
        records.find((item) => item.requestId === id)!.level,
        "error",
      );
    }
  } finally {
    await telemetry.shutdown();
    await new Promise<void>((resolve) => collector.close(() => resolve()));
  }
});
