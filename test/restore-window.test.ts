// Failures: a release migrates while Neon can restore less than a week back;
// an unconfigured check passes silently; a Neon API error or a missing field
// reads as a pass; the API key reaches the receipt, logs or request URL.
import test from "node:test";
import assert from "node:assert/strict";
import { checkRestoreWindow } from "../scripts/restore-window.mjs";

const key = "neon-key-fixture";
const project = (seconds: unknown) =>
  (async (url: string, init: { headers: Record<string, string> }) => {
    assert.equal(
      url,
      "https://console.neon.tech/api/v2/projects/winter-sky-123456",
    );
    assert.equal(init.headers.authorization, `Bearer ${key}`);
    return Response.json({ project: { history_retention_seconds: seconds } });
  }) as unknown as typeof fetch;
const configured = { NEON_API_KEY: key, NEON_PROJECT_ID: "winter-sky-123456" };

test("an unconfigured check warns and lets the release continue", async () => {
  const warnings: string[] = [];
  const result = await checkRestoreWindow({}, project(0), (message) =>
    warnings.push(message),
  );
  assert.deepEqual(result, { checked: false });
  assert.match(warnings[0]!, /^::warning::.*NEON_API_KEY/);
});

test("a window of at least 7 days passes and is recorded", async () => {
  const result = await checkRestoreWindow(configured, project(604800));
  assert.deepEqual(result, { checked: true, hours: 168, requiredHours: 168 });
  assert(!JSON.stringify(result).includes(key));
});

test("a shorter window stops the release before migrating", async () => {
  await assert.rejects(
    checkRestoreWindow(configured, project(86400)),
    /restore 24 hours back.*needs at least 168/,
  );
});

test("an API failure or unreadable window never passes", async () => {
  await assert.rejects(checkRestoreWindow(configured, project(undefined)));
  await assert.rejects(checkRestoreWindow(configured, project("604800")));
  const failing = (async () =>
    new Response("{}", { status: 401 })) as unknown as typeof fetch;
  await assert.rejects(
    checkRestoreWindow(configured, failing),
    (error: Error) => /401/.test(error.message) && !error.message.includes(key),
  );
  await assert.rejects(
    checkRestoreWindow(
      { ...configured, NEON_PROJECT_ID: "../projects" },
      project(604800),
    ),
  );
});
