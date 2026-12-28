// Failures: the database is unreachable when the dashboard first loads, and the
// page crashes on the server instead of saying so, which logs a false crash and
// leaves the page blank until its scripts run; the browser then draws something
// else than the server sent; a person in a company workspace gets no way to
// their personal one, or a person who isn't in one is offered it.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chromium } from "playwright";
import { clerkBuildFixture } from "./clerk-build-fixture.ts";
import { createHostedHTTPFixture } from "./hosted-http-fixture.ts";
import { performanceDatabase } from "./performance-database.ts";
import { testPort } from "./test-port.ts";

const database = await performanceDatabase();
process.env.LUX_TEST_DATABASE_URL = database.url;
const lines: Record<string, unknown>[] = [];
let app: Awaited<ReturnType<typeof createHostedHTTPFixture>> | undefined;
const browser = await chromium.launch();
try {
  const closed = await testPort();
  app = await createHostedHTTPFixture(
    // Nothing listens here, so every read of the database fails.
    { DATABASE_URL: `postgresql://lux@127.0.0.1:${closed}/lux` },
    (line) => {
      try {
        lines.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // Framework output, not a Lux log line.
      }
    },
  );
  const { origin } = app;
  for (const width of [1440, 390])
    for (const workspace of [undefined, `workspace:${randomUUID()}`]) {
      const name = `${workspace ? "company" : "personal"} workspace at ${width}px`;
      const context = await browser.newContext({
        viewport: { width, height: width === 390 ? 844 : 900 },
      });
      await context.route(`${clerkBuildFixture().issuer}/**`, (route) =>
        route.abort(),
      );
      await context.addCookies([
        {
          name: "__session",
          value: app.token("user_load_failure"),
          url: origin,
        },
        {
          name: "__client_uat",
          value: String(Math.floor(Date.now() / 1000)),
          url: origin,
        },
        ...(workspace
          ? [{ name: "lux_workspace", value: workspace, url: origin }]
          : []),
      ]);

      // Without scripts, a person sees only what the server drew.
      const html = await (await context.request.get(origin)).text();
      assert.match(html, /class="load-failure"/, `${name}: the server's page`);

      const page = await context.newPage();
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(origin);
      const retry = page.getByRole("button", { name: "Try again" });
      await retry.waitFor();
      await page.addStyleTag({
        content: ".load-failure { gap: 0 !important }",
      });
      const spacing = await retry.evaluate((retryButton) => {
        const failure = retryButton.closest(".load-failure")!;
        const panel = failure.closest("main")!.getBoundingClientRect();
        const banner = failure.firstElementChild!.getBoundingClientRect();
        const text = failure.querySelector("p")!.getBoundingClientRect();
        const button = retryButton.getBoundingClientRect();
        return {
          left: banner.left - panel.left,
          right: panel.right - banner.right,
          button: button.left - panel.left,
          gap: button.top - banner.bottom,
          above: text.top - banner.top,
          below: banner.bottom - text.bottom,
        };
      });
      const inset = width === 390 ? 16 : 36;
      assert(Math.abs(spacing.left - inset) <= 0.5, name);
      assert(Math.abs(spacing.right - inset) <= 0.5, name);
      assert(Math.abs(spacing.button - inset) <= 0.5, name);
      assert(
        Math.abs(spacing.gap - 12) <= 0.5,
        `${name}: expected 12px between the error and Try again, got ${spacing.gap}px`,
      );
      assert(
        spacing.above > 0 && Math.abs(spacing.above - spacing.below) <= 0.5,
        name,
      );
      const personal = page.getByRole("button", {
        name: "Open personal workspace",
      });
      if (workspace) await personal.waitFor();
      else {
        // The server never shows the switch. Wait for a client render before
        // checking that it stays absent in a personal workspace.
        const error = "The workspace is still unavailable.";
        await page.route("**/api/state", (route) =>
          route.fulfill({ status: 503, json: { error } }),
        );
        // Before hydration this button reloads the document. Only the
        // dashboard handler requests the state we replaced above.
        await retry
          .and(page.locator("button:not([data-startup-reload])"))
          .click();
        await page.getByText(error, { exact: true }).waitFor();
        assert.equal(await personal.count(), 0, name);
      }
      assert.deepEqual(errors, [], name);
      await context.unrouteAll({ behavior: "ignoreErrors" });
      await context.close();
    }
  assert.deepEqual(
    lines.filter((line) => line.message === "A page crashed on the server"),
    [],
  );
  console.log("ok - the dashboard says why it could not load");
} finally {
  await browser.close();
  await app?.close();
  await database.close();
}
