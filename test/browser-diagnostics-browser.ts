// Real Chromium -> production Next -> real Clerk JWT -> PostgreSQL quotas ->
// structured logs. Only the external Clerk browser SDK and deliberate failures
// are intercepted. No paid services or production accounts are used.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { chromium } from "playwright";
import { createHostedHTTPFixture } from "./hosted-http-fixture.ts";
import { clerkBuildFixture } from "./clerk-build-fixture.ts";
import { checkPage } from "./ui-audit.ts";

const app = await createHostedHTTPFixture();
const browser = await chromium.launch();
const output = "test-results/browser-diagnostics";
await mkdir(output, { recursive: true });
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const reports: any[] = [];
const ui: any[] = [];
let releaseSDK!: () => void;
const externalSDK = new Promise<void>((resolve) => {
  releaseSDK = resolve;
});
async function open(width = 1440, theme: "light" | "dark" = "dark") {
  const context = await browser.newContext({
    viewport: { width, height: 960 },
    colorScheme: theme,
  });
  const userId = `user_browser_${randomUUID()}`;
  // Read before the session is signed. Clerk sends a browser to its own site
  // when the session is older than this.
  const signedInAt = String(Math.floor(Date.now() / 1000));
  await context.addCookies([
    {
      name: "__session",
      value: app.token(userId),
      url: app.origin,
      httpOnly: true,
      sameSite: "Lax",
    },
    {
      name: "__client_uat",
      value: signedInAt,
      url: app.origin,
    },
  ]);
  await context.route(`${clerkBuildFixture().issuer}/**`, async (route) => {
    await externalSDK;
    await route.abort().catch(() => {});
  });
  const page = await context.newPage();
  page.on("request", (request) => {
    if (request.url().endsWith("/api/diagnostics/browser"))
      reports.push(request.postDataJSON());
  });
  await page.goto(app.origin, { waitUntil: "domcontentloaded" });
  await page
    .getByRole("button", { name: "Settings", exact: true })
    .filter({ visible: true })
    .click();
  await page.getByText("Add project", { exact: true }).waitFor();
  await page.keyboard.press("Escape");
  return { context, page, userId };
}
try {
  const { context, page } = await open();
  const nextReport = () =>
    page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/diagnostics/browser") &&
        response.request().postDataJSON().kind === "uncaught",
    );
  const received = nextReport();
  await page.evaluate(() => {
    for (let i = 0; i < 100; i++) {
      const error = new TypeError(
        "private-customer-text Bearer private-token user@example.test",
      );
      error.stack = `TypeError: private-customer-text\n    at example (${location.origin}/_next/static/chunks/example.js?token=private-token:12:34)`;
      window.dispatchEvent(new ErrorEvent("error", { error }));
    }
  });
  assert.equal((await received).status(), 202);
  assert.equal(
    reports.filter((report) => report.kind === "uncaught").length,
    1,
  );
  const rejection = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/diagnostics/browser") &&
      response.request().postDataJSON().kind === "unhandled_rejection",
  );
  await page.evaluate(() => {
    void Promise.reject(new Error("private-rejection"));
  });
  assert.equal((await rejection).status(), 202);
  for (const secret of [
    "private-customer-text",
    "private-token",
    "user@example.test",
    "private-rejection",
    "http://",
  ])
    assert(!JSON.stringify(reports).includes(secret), secret);
  const outgoing = reports.length;
  await page.route("**/api/diagnostics/browser", (route) => route.abort());
  const failed = page.waitForEvent("requestfailed", (request) =>
    request.url().endsWith("/api/diagnostics/browser"),
  );
  await page.evaluate(() =>
    window.dispatchEvent(
      new ErrorEvent("error", { error: new RangeError("private-range-error") }),
    ),
  );
  await failed;
  // A later copy of the same error is suppressed even after delivery failed.
  await page.evaluate(() =>
    window.dispatchEvent(
      new ErrorEvent("error", { error: new RangeError("private-range-error") }),
    ),
  );
  assert.equal(reports.length, outgoing + 1);
  await context.close();

  for (const width of [390, 1440])
    for (const theme of ["light", "dark"] as const) {
      const { context, page } = await open(width, theme);
      const reference = randomUUID();
      await page.route("**/api/state*", (route) =>
        route.fulfill({
          status: 503,
          contentType: "application/json",
          headers: { "X-Lux-Request-Id": reference },
          body: JSON.stringify({
            error: "Lux is temporarily unavailable. Please try again later.",
          }),
        }),
      );
      await page.evaluate(() =>
        document.dispatchEvent(new Event("visibilitychange")),
      );
      await page.getByText(new RegExp(`Reference: ${reference}`)).waitFor();
      await page.getByText(new RegExp(`Reference: ${reference}`)).click();
      const noticeReport = await checkPage(page, policy);
      await writeFile(
        `${output}/${width}-${theme}-reference-ui.json`,
        JSON.stringify(noticeReport, null, 2),
      );
      await page.screenshot({
        path: `${output}/${width}-${theme}-reference.png`,
        fullPage: true,
      });
      assert.deepEqual(noticeReport.findings, []);
      await page.unroute("**/api/state*");
      await page.reload({ waitUntil: "domcontentloaded" });
      await page
        .getByRole("button", { name: "Settings", exact: true })
        .filter({ visible: true })
        .click();
      await page.getByText("Add project", { exact: true }).waitFor();
      await page.keyboard.press("Escape");
      const caught = page.waitForResponse(
        (response) =>
          response.url().endsWith("/api/diagnostics/browser") &&
          response.request().postDataJSON().kind === "render",
      );
      // Usage is a lazy view. Fail its real bundle, then inspect the app's actual
      // error boundary and keyboard-operable recovery control.
      await page.route("**/_next/static/chunks/*.js*", (route) =>
        route.abort(),
      );
      await page.evaluate(() => {
        location.hash = "usage";
      });
      await page
        .getByText("Could not load this view.", { exact: true })
        .waitFor();
      assert.equal((await caught).status(), 202);
      await page.mouse.move(0, 0);
      await page.getByRole("button", { name: "Reload", exact: true }).focus();
      const report = await checkPage(page, policy);
      ui.push({
        width,
        requestedTheme: theme,
        renderedTheme: await page.locator("html").getAttribute("data-mode"),
        findings: report.findings,
      });
      await writeFile(
        `${output}/${width}-${theme}-ui.json`,
        JSON.stringify(report, null, 2),
      );
      await page.screenshot({
        path: `${output}/${width}-${theme}.png`,
        fullPage: true,
      });
      assert.deepEqual(report.findings, []);
      await page.unroute("**/_next/static/chunks/*.js*");
      await Promise.all([
        page.waitForEvent("domcontentloaded"),
        page.keyboard.press("Enter"),
      ]);
      await page
        .getByRole("button", { name: "Settings", exact: true })
        .filter({ visible: true })
        .waitFor();
      await context.close();
    }

  const body = {
    kind: "uncaught",
    errorType: "Error",
    reason: "unknown",
    view: "workspace",
    release: "local",
    frames: [],
  };
  for (const [headers, expected] of [
    [{ origin: app.origin }, 202],
    [{ ...app.headers(), origin: "https://evil.example" }, 403],
  ] as const) {
    const response = await fetch(app.origin + "/api/diagnostics/browser", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, expected);
    await response.body?.cancel();
  }
  await writeFile(
    `${output}/journey.json`,
    JSON.stringify(
      {
        command: "node test/browser-diagnostics-browser.ts",
        expected:
          "Browser errors reach authenticated ingestion once, without private text; lazy-view failure reports and recovers at each viewport",
        paidCalls: 0,
        reports,
        ui,
      },
      null,
      2,
    ),
  );
} finally {
  releaseSDK();
  await browser.close();
  await app.close();
}
