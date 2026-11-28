import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createHostedHTTPFixture } from "./hosted-http-fixture.ts";
const app = await createHostedHTTPFixture();
try {
  assert.equal((await fetch(app.origin + "/api")).status, 401);
  const response = await fetch(app.origin + "/api", { headers: app.headers() });
  assert.equal(response.status, 200, await response.clone().text());
  const guide = await response.json();
  assert(Array.isArray(guide.operations));
  assert(
    guide.operations.some(
      (operation: string[]) => operation[0] === "GET" && operation[1] === "/",
    ),
  );
  assert.equal(response.headers.get("cache-control"), "no-store");
  await mkdir("test-results/readiness-f06-guide", { recursive: true });
  await writeFile(
    "test-results/readiness-f06-guide/http.json",
    JSON.stringify(
      {
        passed: true,
        anonymous: 401,
        signedIn: 200,
        operations: guide.operations.length,
        scope:
          "Production Next HTTP and Clerk JWT verification; no external provider calls",
      },
      null,
      2,
    ),
  );
} finally {
  await app.close();
}
