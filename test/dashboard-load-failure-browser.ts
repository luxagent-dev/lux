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
import { freePort } from "../scripts/local.ts";

const database = await performanceDatabase();
process.env.LUX_TEST_DATABASE_URL = database.url;
const lines: Record<string, unknown>[] = [];
let app: Awaited<ReturnType<typeof createHostedHTTPFixture>> | undefined;
const browser = await chromium.launch();
try {
  const closed = await freePort();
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
      await page.addInitScript(() => {
        let first: number | undefined;
        const observer = new MutationObserver(() => {
          const retry = document.querySelector(".load-failure button");
          if (!retry) return;
          first ??= performance.now();
          if (!retry.hasAttribute("data-startup-reload")) {
            observer.disconnect();
            console.log(
              "Retry ready",
              JSON.stringify({
                first,
                ready: performance.now(),
                gap: performance.now() - first,
              }),
            );
          }
        });
        observer.observe(document, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ["data-startup-reload"],
        });
      });
      page.on("console", (msg) => {
        if (msg.text().startsWith("Retry ready")) console.log(name, msg.text());
      });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(origin);
      const retry = page.getByRole("button", { name: "Try again" });
      await retry.waitFor();
      const spacing = await page.evaluate(() => {
        const failure = document.querySelector(".load-failure")!;
        const panel = failure.closest("main")!.getBoundingClientRect();
        const banner = failure.firstElementChild!.getBoundingClientRect();
        const text = failure.querySelector("p")!.getBoundingClientRect();
        const button = failure.querySelector("button")!.getBoundingClientRect();
        return {
          left: banner.left - panel.left,
          right: panel.right - banner.right,
          button: button.left - panel.left,
          above: text.top - banner.top,
          below: banner.bottom - text.bottom,
        };
      });
      const inset = width === 390 ? 16 : 36;
      assert(Math.abs(spacing.left - inset) <= 0.5, name);
      assert(Math.abs(spacing.right - inset) <= 0.5, name);
      assert(Math.abs(spacing.button - inset) <= 0.5, name);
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
        await page
          .locator(".load-failure button:not([data-startup-reload])")
          .waitFor();
        await retry.click();
        await page.getByText(error, { exact: true }).waitFor();
        assert.equal(await personal.count(), 0, name);
      }
      if (width === 390 && workspace) {
        const blocked = await context.newPage();
        await blocked.route("**/_next/static/**/*.js*", (route) =>
          route.abort(),
        );
        let stateCalls = 0;
        const error = "The workspace is still unavailable.";
        await blocked.route("**/api/state", (route) => {
          stateCalls++;
          return route.fulfill({ status: 503, json: { error } });
        });
        await blocked.goto(origin + "#agents");
        const button = blocked.getByRole("button", { name: "Try again" });
        assert.equal(await button.getAttribute("data-startup-reload"), "");
        const [response] = await Promise.all([
          blocked.waitForResponse((r) => r.request().isNavigationRequest()),
          button.click(),
        ]);
        await button.waitFor();
        console.log(
          "Early press",
          response.status(),
          response.request().resourceType(),
          new URL(blocked.url()).hash,
          stateCalls,
          await blocked.locator(".load-failure p").innerText(),
        );
        assert.equal(stateCalls, 0);
        await blocked.getByText(error, { exact: true }).waitFor();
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
