// Production Next -> real Clerk JWT validation -> PostgreSQL. A schema failure
// is deliberate; no vendor writes or paid model calls are permitted.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createHostedHTTPFixture } from "./hosted-http-fixture.ts";

const app = await createHostedHTTPFixture();
const results: { path: string; status: number; requestId: string | null }[] =
  [];
try {
  for (const [path, method] of [
    ["/api/state", "GET"],
    ["/api/v1/state", "GET"],
    ["/api/worker/store", "POST"],
    ["/api/cron", "GET"],
    ["/mcp", "POST"],
  ] as const) {
    const response = await fetch(app.origin + path, {
      method,
      ...(path.includes("/worker/")
        ? {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              runId: "11111111-1111-4111-8111-111111111111",
              requestId: "22222222-2222-4222-8222-222222222222",
              method: "get",
              args: [],
            }),
          }
        : {}),
    });
    const requestId = response.headers.get("X-Lux-Request-Id");
    assert.equal(response.status, 401, path);
    assert.match(requestId || "", /^[a-f0-9-]{36}$/);
    if (response.headers.get("content-type")?.includes("application/json")) {
      const body = await response.json();
      assert.equal(body.requestId, requestId);
    } else await response.body?.cancel();
    results.push({ path, status: response.status, requestId });
  }
  await app.pool.query("DELETE FROM lux_migrations");
  const response = await fetch(app.origin + "/api/state", {
    headers: app.headers(),
  });
  assert.equal(response.status, 503);
  const body = await response.json();
  assert.equal(body.code, "database_migration_required");
  assert.equal(body.requestId, response.headers.get("X-Lux-Request-Id"));
  assert(!JSON.stringify(body).includes("stack"));
  results.push({
    path: "/api/state (schema unavailable)",
    status: response.status,
    requestId: body.requestId,
  });
  assert.equal(
    new Set(results.map((result) => result.requestId)).size,
    results.length,
  );
  await mkdir("test-results/observability", { recursive: true });
  await writeFile(
    "test-results/observability/production-http-references.json",
    JSON.stringify(
      {
        command: "node test/request-references-http.ts",
        expected:
          "Every response has a distinct request reference; JSON errors include the same reference",
        paidCalls: 0,
        results,
      },
      null,
      2,
    ),
  );
} finally {
  await app.close();
}
