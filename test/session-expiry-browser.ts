import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { checkPage } from "./ui-audit.ts";

// Failures: an expired session stays on a dead page instead of opening
// sign-in; sign-in does not say why it opened; path/query/hash is lost; a
// sign-in that returns to a still-rejected session loops back to sign-in
// instead of showing the link; JSON/plain 401 has no recovery; a second request
// escapes after expiry; a modal hides the link; 403/500 expires a valid
// session; the compact link clips, loses focus or misses its touch target.
const directory = await mkdtemp(join(tmpdir(), "lux-session-expiry-"));
const app = await createLux({ directory, port: 0, worker: false });
const project = app.store.insert(
  "project",
  projectSchema.parse({ origin: "https://shop.example.test" }),
);
app.store.insert(
  "agent",
  agentSchema.parse({ projectId: project.id, name: "Checkout recovery" }),
);
const output =
  process.env.LUX_SESSION_ARTIFACTS || "test-results/session-expiry";
await mkdir(output, { recursive: true });
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const browser = await chromium.launch();
const results: unknown[] = [];
try {
  for (const viewport of [{ width: 390, height: 844 }]) {
    for (const colorScheme of ["dark"] as const) {
      const context = await browser.newContext({
        viewport,
        colorScheme,
        deviceScaleFactor: 2,
        reducedMotion: "reduce",
      });
      const page = await context.newPage();
      page.setDefaultTimeout(10000);
      await page.addInitScript(
        (theme) =>
          document.addEventListener("DOMContentLoaded", () => {
            document.documentElement.dataset.mode = theme;
            document.documentElement.style.colorScheme = theme;
          }),
        colorScheme,
      );
      await page.route("**/sign-in?**", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: "<title>Sign-in navigation fixture</title>",
        }),
      );
      const verify = async (destination: string, name: string) => {
        const banner = page.locator("#notice.session-notice");
        const link = banner.getByRole("link", { name: "Sign in", exact: true });
        await link.waitFor();
        await page.waitForTimeout(1800);
        assert.equal(
          new URL(page.url()).pathname,
          new URL(destination, app.origin).pathname,
        );
        const bounds = (await banner.boundingBox())!;
        const text = (await banner
          .locator(".session-notice-message")
          .boundingBox())!;
        assert.equal(bounds.height, 44);
        assert(
          Math.abs(bounds.x + bounds.width / 2 - text.x - text.width / 2) < 1,
        );
        assert(
          Math.abs(bounds.y + bounds.height / 2 - text.y - text.height / 2) < 1,
        );
        assert.equal(
          await link.evaluate(
            (element) => getComputedStyle(element).textDecorationLine,
          ),
          "underline",
        );
        assert((await link.boundingBox())!.height >= 44);
        assert.equal(
          new URL(
            (await link.getAttribute("href"))!,
            app.origin,
          ).searchParams.get("redirect_url"),
          destination,
        );
        await link.focus();
        assert(
          await link.evaluate((element) => element === document.activeElement),
        );
        const report = await checkPage(page, policy);
        assert.deepEqual(report.findings, []);
        await page.screenshot({
          path: `${output}/${viewport.width}-${colorScheme}-${name}.png`,
        });
        results.push({ viewport, colorScheme, name, bounds, text, report });
        await link.click();
        await signIn(destination);
      };
      const signIn = async (destination: string) => {
        await page.waitForURL((url) => url.pathname === "/sign-in");
        const url = new URL(page.url());
        assert.equal(url.searchParams.get("redirect_url"), destination);
        assert.equal(url.searchParams.get("reason"), "session-ended");
      };
      const destination = "/reviews/luxagent-dev/lux?tab=activity";
      for (const json of [true, false]) {
        await page.route("**/api/state*", (route) =>
          route.fulfill({
            status: 401,
            contentType: json ? "application/json" : "text/plain",
            body: json
              ? JSON.stringify({ error: "Sign in to continue." })
              : "Unauthorized",
          }),
        );
        // A fresh expiry opens sign-in without a click.
        await page.goto(app.origin + destination);
        await signIn(destination);
        results.push({ name: json ? "redirect-json" : "redirect-plain" });
        // Back from sign-in within a minute and still rejected: show the link.
        await page.goto(app.origin + destination);
        await verify(destination, json ? "initial-json" : "initial-plain");
        await page.unroute("**/api/state*");
        await page.evaluate(() => sessionStorage.clear());
      }
      {
        // An expiry while working opens sign-in for the current page.
        const target = "/?from=notification#agents";
        await page.goto(app.origin + target);
        await page
          .getByRole("link", { name: "Checkout recovery", exact: true })
          .waitFor();
        await page.route("**/api/state*", (route) =>
          route.fulfill({
            status: 401,
            json: { error: "Sign in to continue." },
          }),
        );
        await page.evaluate(() =>
          document.dispatchEvent(new Event("visibilitychange")),
        );
        await signIn(target);
        results.push({ name: "redirect-while-working" });
        await page.unroute("**/api/state*");
      }
      for (const modal of [true]) {
        const target = "/?from=notification#agents";
        await page.goto(app.origin + target);
        await page
          .getByRole("link", { name: "Checkout recovery", exact: true })
          .waitFor();
        if (modal) {
          await page
            .getByRole("button", { name: "Filter", exact: true })
            .click();
          await page.getByRole("dialog").waitFor();
        }
        let reads = 0;
        await page.route("**/api/state*", (route) => {
          reads++;
          return route.fulfill({
            status: 401,
            json: { error: "Sign in to continue." },
          });
        });
        await page.evaluate(() =>
          document.dispatchEvent(new Event("visibilitychange")),
        );
        await page.locator("#notice.session-notice").waitFor();
        await page.getByRole("dialog").waitFor({ state: "hidden" });
        await page.waitForTimeout(1800);
        assert(
          await page
            .locator("#new-agent")
            .evaluate((element) => Boolean(element.closest("[inert]"))),
        );
        const previous = reads;
        await page.evaluate(() =>
          document.dispatchEvent(new Event("visibilitychange")),
        );
        await page.waitForTimeout(100);
        assert.equal(reads, previous);
        await verify(target, modal ? "expired-modal" : "expired");
        await page.unroute("**/api/state*");
      }
      for (const status of [403, 500]) {
        const message =
          status === 403 ? "You do not have access." : "Service unavailable.";
        await page.route("**/api/state*", (route) =>
          route.fulfill({ status, json: { error: message } }),
        );
        await page.goto(app.origin + destination);
        await page.getByText(message, { exact: true }).waitFor();
        assert.equal(await page.locator(".session-notice").count(), 0);
        assert.equal(new URL(page.url()).pathname, "/reviews/luxagent-dev/lux");
        await page.unroute("**/api/state*");
      }
      await context.close();
    }
  }
  await writeFile(
    join(output, "receipt.json"),
    JSON.stringify(
      {
        passed: true,
        scenario:
          "Compact linked session recovery preserves the destination, blocks authenticated controls and requests, and handles initial or expired sessions.",
        fixtures:
          "Synthetic API responses and intercepted sign-in document; no external auth or paid runs.",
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
