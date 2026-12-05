import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, writeFile } from "node:fs/promises";
import { createHostedHTTPFixture } from "./hosted-http-fixture.ts";

// Clerk only checks which site a session token was issued to when Lux names
// its own site. Without APP_ORIGIN, Lux must refuse browser sessions instead
// of accepting a token issued to another site on the same Clerk instance.
test("a deployment without APP_ORIGIN refuses browser sessions", async () => {
  const fixture = await createHostedHTTPFixture({ APP_ORIGIN: "" });
  const results: { azp: string; status: number }[] = [];
  try {
    for (const azp of ["https://attacker.test", fixture.origin]) {
      const response = await fetch(`${fixture.origin}/api/state`, {
        headers: fixture.headers(fixture.operatorUserId, { azp }),
      });
      results.push({ azp, status: response.status });
    }
  } finally {
    await fixture.close();
  }
  await mkdir("test-results", { recursive: true });
  await writeFile(
    "test-results/session-origin-http.json",
    JSON.stringify({ appOrigin: "", results }, null, 2),
  );
  for (const result of results)
    assert.equal(result.status, 401, `A token for ${result.azp} was accepted.`);
});
