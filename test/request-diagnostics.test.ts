// Failure modes: caller-forged/reused IDs; concurrent requests lose correlation;
// errors before authentication have no reference; secrets escape in responses;
// wrapping changes status, body, cookies, or authentication challenges.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { requestDiagnostics, failure } from "../src/hosted-api.ts";
import { log } from "../src/operational-logs.ts";
import { observe } from "../src/observability.ts";

test("HTTP failures return the same safe reference as their server logs", async (t) => {
  const records: any[] = [];
  t.mock.method(console, "error", (line: string) =>
    records.push(JSON.parse(line)),
  );
  const server = createServer(async (incoming, outgoing) => {
    const request = new Request(`http://localhost${incoming.url}`, {
      headers: { "X-Lux-Request-Id": "forged-reference" },
    });
    const response = await requestDiagnostics(request, async () => {
      if (incoming.url === "/ok")
        return new Response("unchanged", {
          status: 201,
          headers: {
            "Set-Cookie": "example=1; HttpOnly",
            "WWW-Authenticate": "Bearer",
          },
        });
      try {
        await observe("api.request", {}, async () => {
          await Promise.resolve();
          log.error("Before failure");
          throw new Error("Bearer private-credential", {
            cause: new Error("original cause"),
          });
        });
      } catch (error) {
        return failure(error);
      }
      throw new Error("unreachable");
    });
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    outgoing.end(await response.text());
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const responses = await Promise.all([
      fetch(origin + "/failure-a"),
      fetch(origin + "/failure-b"),
    ]);
    const ids = new Set<string>();
    for (const response of responses) {
      assert.equal(response.status, 500);
      const body = await response.json();
      assert.match(body.requestId, /^[a-f0-9-]{36}$/);
      assert.equal(response.headers.get("X-Lux-Request-Id"), body.requestId);
      assert(!JSON.stringify(body).includes("private-credential"));
      ids.add(body.requestId);
      const matching = records.filter(
        (record) => record.requestId === body.requestId,
      );
      assert.equal(matching.length, 2);
      assert(
        matching.some(
          (record) => record.error?.cause?.message === "original cause",
        ),
      );
    }
    assert.equal(ids.size, 2);
    assert(!JSON.stringify(records).includes("private-credential"));
    const success = await fetch(origin + "/ok");
    assert.equal(success.status, 201);
    assert.equal(await success.text(), "unchanged");
    assert.equal(success.headers.get("set-cookie"), "example=1; HttpOnly");
    assert.equal(success.headers.get("www-authenticate"), "Bearer");
    await mkdir("test-results/observability", { recursive: true });
    await writeFile(
      "test-results/observability/request-references.json",
      JSON.stringify(
        {
          command: "node --test test/request-diagnostics.test.ts",
          paidCalls: 0,
          requestIds: [...ids],
          records,
        },
        null,
        2,
      ),
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
