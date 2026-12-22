import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { performanceDatabase } from "./performance-database.ts";
import { createHostedHTTPFixture } from "./hosted-http-fixture.ts";
import { freePort } from "../scripts/local.ts";
// Failures: a page crashes on the server, the person sees "Could not load this
// view", and the platform logs hold no line that says which page or why; the
// line repeats a secret from the page's address.
const database = await performanceDatabase();
process.env.LUX_TEST_DATABASE_URL = database.url;
let app: Awaited<ReturnType<typeof createHostedHTTPFixture>> | undefined;
const lines: Record<string, unknown>[] = [];
try {
  const closed = await freePort();
  app = await createHostedHTTPFixture(
    {
      // Nothing listens here, so every page that reads the database fails.
      DATABASE_URL: `postgresql://lux@127.0.0.1:${closed}/lux`,
    },
    (line) => {
      try {
        lines.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // Framework output, not a Lux log line.
      }
    },
  );
  const secret = randomBytes(32).toString("base64url");
  const response = await fetch(`${app.origin}/alert-emails?token=${secret}`);
  await response.text();
  const crashed = () =>
    lines.filter((line) => line.message === "A page crashed on the server");
  for (let i = 0; i < 40 && !crashed().length; i++) await delay(50);
  const found = crashed();
  assert.equal(found.length, 1, JSON.stringify(lines));
  assert.equal(found[0]!.level, "error");
  assert(JSON.stringify(found[0]!.detail).includes("/alert-emails"));
  assert.match(JSON.stringify(found[0]!.error), /ECONNREFUSED/);
  assert(!JSON.stringify(lines).includes(secret));
  await mkdir("test-results/page-crash-logs", { recursive: true });
  await writeFile(
    "test-results/page-crash-logs/receipt.json",
    JSON.stringify(
      { passed: true, status: response.status, line: found[0] },
      null,
      2,
    ),
  );
  console.log("ok - pages that crash on the server are logged");
} finally {
  await app?.close();
  await database.close();
}
