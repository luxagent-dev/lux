// Real browser on the sign-up page -> production Next -> structured logs.
// Failure modes: a page that breaks before sign-in leaves no trace; a report
// carries private text or names an account; reports from another site are kept;
// a flood fills the logs, or looks like an outage in the operator overview.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { chromium } from "playwright";
import { createHostedHTTPFixture } from "./hosted-http-fixture.ts";
import { clerkBuildFixture } from "./clerk-build-fixture.ts";

const lines: any[] = [];
const app = await createHostedHTTPFixture(undefined, (line) => {
  try {
    lines.push(JSON.parse(line));
  } catch {
    // Next also prints plain text.
  }
});
const browser = await chromium.launch();
const signedOut = () =>
  lines.filter((line) => line.message === "Browser error while signed out");
try {
  const page = await browser.newPage();
  await page
    .context()
    .route(`${clerkBuildFixture().issuer}/**`, (route) => route.abort());
  await page.goto(`${app.origin}/sign-up`, { waitUntil: "domcontentloaded" });
  const answered = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/diagnostics/browser") &&
      response.request().postDataJSON().errorType === "RangeError",
  );
  // The listener starts with the page's own scripts.
  await page.waitForLoadState("load");
  await page.evaluate(() =>
    window.dispatchEvent(
      new ErrorEvent("error", {
        error: new RangeError("private-text user@example.test"),
      }),
    ),
  );
  assert.equal((await answered).status(), 202);

  const send = (origin: string) =>
    fetch(`${app.origin}/api/diagnostics/browser`, {
      method: "POST",
      headers: { origin, "Content-Type": "application/json" },
      body: JSON.stringify({
        kind: "uncaught",
        errorType: "Error",
        reason: "unknown",
        view: "sign-in",
        release: "local",
        frames: [],
      }),
    }).then(async (response) => {
      await response.body?.cancel();
      return response.status;
    });
  assert.equal(await send("https://evil.example"), 403);
  const statuses: number[] = [];
  for (let i = 0; i < 15; i++) statuses.push(await send(app.origin));
  assert.equal(statuses[0], 202);
  assert.equal(statuses.at(-1), 429);

  for (let i = 0; i < 50 && !signedOut().length; i++)
    await new Promise((resolve) => setTimeout(resolve, 100));
  const line = signedOut().find(
    (item) => item.detail.errorType === "RangeError",
  );
  assert(line, "The sign-up page error was not logged.");
  assert.equal(line.level, "warn");
  assert.equal(line.detail.view, "sign-up");
  assert.equal(line.owner, undefined);
  assert(signedOut().length <= 10, `${signedOut().length} reports were kept`);
  assert.doesNotMatch(JSON.stringify(lines), /private-text|user@example/);
  await mkdir("test-results/observability", { recursive: true });
  await writeFile(
    "test-results/observability/signed-out-browser-errors.json",
    JSON.stringify(
      {
        command: "node test/signed-out-browser-errors-http.ts",
        line,
        statuses,
      },
      null,
      2,
    ),
  );
  console.log("ok - signed-out browser errors are logged and limited");
} finally {
  for (const context of browser.contexts())
    await context.unrouteAll({ behavior: "ignoreErrors" });
  await browser.close();
  await app.close();
}
