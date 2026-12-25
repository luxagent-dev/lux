// Failure cases: a page opened the moment the dashboard shows after signing in
// gives way to Findings, or loses its address, when the refresh Clerk asks for
// arrives; keeping it breaks Back to the dashboard's first page.
// Uses the production Next server and PostgreSQL. Clerk's own form needs Clerk,
// so the test takes the same steps through Next's router that its library takes.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chromium } from "playwright";
import { clerkBuildFixture } from "./clerk-build-fixture.ts";
import { createHostedHTTPFixture } from "./hosted-http-fixture.ts";
import { performanceDatabase } from "./performance-database.ts";

type NextWindow = Window & {
  kept?: boolean;
  wrote?: boolean;
  next: { router: { push(url: string): void; refresh(): void } };
};
const database = await performanceDatabase();
process.env.LUX_TEST_DATABASE_URL = database.url;
const browser = await chromium.launch();
let app: Awaited<ReturnType<typeof createHostedHTTPFixture>> | undefined;
try {
  app = await createHostedHTTPFixture({ LUX_RUNTIME: "local" });
  const { origin, pool, token } = app;
  const clerk = clerkBuildFixture();
  for (const width of [1440, 390])
    for (const loading of [true, false]) {
      const at = `${width}, ${loading ? "while the dashboard loads" : "once it is ready"}`;
      const context = await browser.newContext({
        viewport: { width, height: 844 },
        reducedMotion: "reduce",
      });
      await context.route(`${clerk.issuer}/**`, (route) => route.abort());
      const page = await context.newPage();
      page.setDefaultTimeout(30_000);
      // Notes when Next's router writes the bare address over the page.
      await page.addInitScript(() => {
        const { replaceState } = History.prototype;
        History.prototype.replaceState = function (state, unused, url) {
          if (url === "/" && location.hash)
            Object.assign(window, { wrote: true });
          replaceState.call(this, state, unused, url);
        };
      });
      await page.goto(`${origin}/sign-in`);
      await page.waitForFunction(() => "next" in window);
      await context.addCookies(
        [
          { name: "__client_uat", value: `${Math.floor(Date.now() / 1000)}` },
          {
            name: "__session",
            value: token(`user_token_email_${randomUUID()}`),
          },
        ].map((cookie) => ({ ...cookie, url: origin })),
      );
      const heading = (name: string) =>
        page.getByRole("heading", { name, level: 1, exact: true }).waitFor();
      // The frame shows at once, and the dashboard when its data is read.
      const held = await pool.connect();
      await held.query("BEGIN");
      if (loading)
        await held.query("LOCK TABLE lux_records IN ACCESS EXCLUSIVE MODE");
      await page.evaluate(() => {
        Object.assign(window, { kept: true });
        (window as unknown as NextWindow).next.router.push("/");
      });
      await page.waitForURL((url) => url.pathname === "/");
      if (!loading) await page.waitForURL(/#findings/);
      await page
        .locator(width === 1440 ? ".lux-sidebar" : ".mobile-menu-bar")
        .getByText("Agents", { exact: true })
        .click();
      await page.waitForURL(/#agents$/);
      await page.evaluate(() =>
        (window as unknown as NextWindow).next.router.refresh(),
      );
      await page.waitForFunction(() => (window as unknown as NextWindow).wrote);
      await held.query("COMMIT");
      held.release();
      // Long enough for the dashboard to take the frame's place.
      await page.waitForTimeout(2500);
      assert.equal(new URL(page.url()).hash, "#agents", at);
      await heading("Agents");

      // Back is not such a write.
      await page.goBack();
      await heading("Findings");
      assert.match(new URL(page.url()).hash, /^(#findings.*)?$/, at);
      await page.goForward();
      await heading("Agents");
      assert.equal(new URL(page.url()).hash, "#agents", at);

      // Nor are the pages after it, there and back.
      const pages = ["Runs", "Reviews"] as const;
      for (const name of pages) {
        await page
          .locator(width === 1440 ? ".lux-sidebar" : ".mobile-menu-bar")
          .getByText(name, { exact: true })
          .click();
        await heading(name);
      }
      await page.goBack();
      await heading("Runs");
      await page.goBack();
      await heading("Agents");
      assert.equal(new URL(page.url()).hash, "#agents", at);
      await page.goBack();
      await heading("Findings");
      for (const name of ["Agents", ...pages]) {
        await page.goForward();
        await heading(name);
      }
      assert(
        await page.evaluate(() => (window as unknown as NextWindow).kept),
        `${at}: the page loaded again`,
      );
      await context.close();
      console.log(`ok   ${at}`);
    }
} finally {
  await browser.close();
  await app?.close();
  await database.close();
}
