import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";

// Browser failures: initial or expired session stays on an API error; redirect
// loses the review path, query or hash; non-JSON 401 misses recovery; permission
// and service errors incorrectly redirect. Sign-in itself is not simulated.
const directory = await mkdtemp(join(tmpdir(), "lux-session-expiry-"));
const app = await createLux({ directory, port: 0, worker: false });
const output = "test-results/session-expiry";
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ channel: "chrome" });
const results: unknown[] = [];
try {
  for (const viewport of [
    { width: 390, height: 844 },
    { width: 1440, height: 900 },
  ]) {
    for (const colorScheme of ["light", "dark"] as const) {
      const context = await browser.newContext({
        viewport,
        colorScheme,
        deviceScaleFactor: 2,
      });
      const page = await context.newPage();
      const destination = "/reviews/gholtzap/lux?tab=activity";
      // Intercept only the destination document. This checks navigation, not
      // Clerk's hosted form or authentication after the redirect.
      await page.route("**/sign-in?**", (route) =>
        route.fulfill({
          status: 200,
          contentType: "text/html",
          body: "<title>Sign-in navigation fixture</title>",
        }),
      );
      for (const json of [true, false]) {
        await page.route("**/api/state", (route) =>
          route.fulfill({
            status: 401,
            contentType: json ? "application/json" : "text/plain",
            body: json
              ? JSON.stringify({ error: "Sign in to continue." })
              : "Unauthorized",
          }),
        );
        await page.goto(app.origin + destination);
        await page.waitForURL((url) => url.pathname === "/sign-in", {
          timeout: 5000,
        });
        assert.equal(
          new URL(page.url()).searchParams.get("redirect_url"),
          destination,
        );
        results.push({
          viewport,
          colorScheme,
          input: json ? "JSON 401" : "plain 401",
          destination: page.url(),
        });
        await page.unroute("**/api/state");
      }
      const hashDestination =
        "/?from=notification#run/33333333-3333-4333-8333-333333333333";
      await page.route("**/api/state", (route) =>
        route.fulfill({
          status: 401,
          contentType: "application/json",
          body: JSON.stringify({ error: "Sign in to continue." }),
        }),
      );
      await page.goto(app.origin + hashDestination);
      await page.waitForURL((url) => url.pathname === "/sign-in", {
        timeout: 5000,
      });
      assert.equal(
        new URL(page.url()).searchParams.get("redirect_url"),
        hashDestination,
      );
      results.push({
        viewport,
        colorScheme,
        input: "hash route session expired",
        destination: page.url(),
      });
      await page.unroute("**/api/state");
      for (const status of [403, 500]) {
        const message =
          status === 403 ? "You do not have access." : "Service unavailable.";
        await page.route("**/api/state", (route) =>
          route.fulfill({
            status,
            contentType: "application/json",
            body: JSON.stringify({ error: message }),
          }),
        );
        await page.goto(app.origin + destination);
        await page.getByText(message, { exact: true }).waitFor();
        assert.equal(new URL(page.url()).pathname, "/reviews/gholtzap/lux");
        results.push({
          viewport,
          colorScheme,
          input: status,
          remainedOnReviewPage: true,
        });
        await page.unroute("**/api/state");
      }
      // Start on the authenticated workspace, then let a later review request
      // discover the expired session. No write or retry is needed to recover.
      await page.route("**/api/reviews", (route) =>
        route.fulfill({
          status: 401,
          contentType: "application/json",
          body: JSON.stringify({ error: "Sign in to continue." }),
        }),
      );
      await page.goto(app.origin + destination);
      await page.waitForURL((url) => url.pathname === "/sign-in", {
        timeout: 5000,
      });
      assert.equal(
        new URL(page.url()).searchParams.get("redirect_url"),
        destination,
      );
      results.push({
        viewport,
        colorScheme,
        input: "review API session expired",
        destination: page.url(),
      });
      await context.close();
    }
  }
  await writeFile(
    join(output, "receipt.json"),
    JSON.stringify(
      {
        scenario:
          "Workspace API authentication failures navigate to sign-in and preserve the full destination.",
        fixtures:
          "Synthetic API responses and an intercepted sign-in destination; no external auth, paid models or writes.",
        results,
      },
      null,
      2,
    ) + "\n",
  );
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
