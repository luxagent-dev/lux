import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { chromium, type Page } from "playwright";
import policy from "../ui-policy.json" with { type: "json" };
import { checkPage } from "./ui-audit.ts";
import { reviewUnmeasuredContrast } from "./ui-contrast.ts";

const browser = await chromium.launch();
const url = process.env.LUX_HOME_URL || "http://localhost:3000/home";
const artifacts = process.env.LUX_HOME_ARTIFACTS || "test-results/homepage";
await mkdir(artifacts, { recursive: true });

const audit = async (page: Page, name: string) => {
  // A dev server adds Next's tools button, which is not part of the page.
  await page.evaluate(() => document.querySelector("nextjs-portal")?.remove());
  const report = await checkPage(page, policy);
  // Decorative layers behind the text stop automatic measurement. Prove those
  // cases from the opaque background the text actually sits on.
  const contrastProof = await reviewUnmeasuredContrast(page, report.findings);
  await writeFile(
    `${artifacts}/${name}-lintapple.json`,
    JSON.stringify({ ...report, contrastProof }, null, 2),
  );
  const measured = new Set(contrastProof.map((item) => item.selector));
  assert.deepEqual(
    report.findings.filter((item) => !measured.has(item.selector)),
    [],
    name,
  );
};

try {
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
  ]) {
    const name = String(viewport.width);
    const page = await browser.newPage({ viewport });
    // The demo answers the dashboard from memory. No API request may leave
    // the page, and no sample site may be opened.
    const leaks: string[] = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.pathname.startsWith("/api") || url.host.endsWith("example.com"))
        leaks.push(`${request.method()} ${request.url()}`);
    });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(url);

    // The header leads to sign-up and pricing.
    assert.equal(
      await page
        .getByRole("link", { name: "Create an agent" })
        .first()
        .getAttribute("href"),
      "/sign-up",
    );
    assert(
      await page
        .getByRole("heading", { level: 1, name: "Find bugs in your web app." })
        .isVisible(),
    );
    for (const target of [page.locator("html"), page.locator("#demo")])
      assert(
        await target.evaluate(
          (element) => element.scrollWidth <= element.clientWidth,
        ),
        `${name}: no horizontal overflow`,
      );
    await audit(page, `${name}-home`);

    // The real dashboard opens on Fixes with the sample workspace.
    await page.locator("#demo").scrollIntoViewIfNeeded();
    const demo = page.frameLocator("#demo iframe");
    await demo
      .getByRole("heading", { name: "Search can’t find the rate limits page" })
      .waitFor();
    await page.screenshot({ path: `${artifacts}/${name}-fixes.png` });
    assert.deepEqual(leaks, [], `${name}: no API or sample-site requests`);
    assert.deepEqual(errors, [], `${name}: no page errors`);
    await page.close();
  }

  // Desktop journey through the demo: create and run an agent, review the
  // drafted fix, and connect a channel. Runs replay scripted steps.
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
  });
  const leaks: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api") || url.host.endsWith("example.com"))
      leaks.push(`${request.method()} ${request.url()}`);
  });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(new URL("/demo", url).href);
  // A marker on the window shows the demo never left the page.
  await page.evaluate(() => Object.assign(window, { demoLoaded: true }));
  const go = (hash: string) =>
    page.evaluate((value) => (window.location.hash = value), hash);

  await page.getByText("Search can’t find the rate limits page").waitFor();
  await go("agents");
  await page.getByText("Account settings").waitFor();
  await page.getByRole("button", { name: "Create agent" }).first().click();
  await page
    .getByLabel("What should Lux test?")
    .fill("https://docs.example.com check every guide link");
  await page.getByRole("button", { name: "Prepare test" }).click();
  await page.getByRole("heading", { name: "Review test plan" }).waitFor();
  await page.getByRole("button", { name: "Start run" }).click();
  await page.waitForURL(/#run\//);
  await page.getByText("Testing in progress").waitFor();
  await page.screenshot({ path: `${artifacts}/run-live.png` });
  await page
    .getByText("Completed", { exact: true })
    .first()
    .waitFor({ timeout: 60_000 });
  await page.screenshot({ path: `${artifacts}/run-finished.png` });

  // The seeded draft fix is ready for review. Merging checks the fix.
  await go("reviews");
  await page
    .getByText("Fix: Checkout fails for returning customers")
    .first()
    .waitFor();
  await page.screenshot({ path: `${artifacts}/review-queue.png` });
  await page.getByRole("button", { name: "Merge to main" }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: /Merge/ })
    .last()
    .click();
  await page.getByText("Merged pull request #41 to main.").waitFor();
  await page.getByText("Nothing waiting for review").waitFor();

  // Slack starts connected. Stopping and reconnecting it returns to
  // Connections without leaving the demo.
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("menuitem", { name: "Connections" }).click();
  await page.getByText("Acme · qa-alerts").waitFor();
  await page.getByRole("button", { name: "Manage Slack alerts" }).click();
  await page.getByRole("button", { name: "Stop Lux alerts" }).click();
  await page.getByRole("button", { name: "Connect Slack" }).click();
  await page.getByText("Acme · qa-alerts").waitFor();
  await page.screenshot({ path: `${artifacts}/connections.png` });
  assert(await page.evaluate(() => "demoLoaded" in window), "same page");

  assert.deepEqual(leaks, [], "no API or sample-site requests");
  assert.deepEqual(errors, [], "no page errors");
  await page.close();

  console.log("Homepage demo: passed");
} finally {
  await browser.close();
}
