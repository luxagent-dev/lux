import assert from "node:assert/strict";
import { chromium } from "playwright";

const browser = await chromium.launch();
const url = process.env.LUX_HOME_URL || "http://localhost:3000";

try {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
  });
  const externalRequests: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("docs.example.com"))
      externalRequests.push(request.url());
  });
  await page.goto(url);
  const demo = page.locator("#demo");
  assert.equal(await demo.locator("input, textarea").count(), 0);
  assert.equal(await demo.locator("h2").count(), 0);
  await demo.getByRole("button", { name: "Run example" }).click();
  await demo
    .getByText("Navigate to https://docs.example.com", { exact: true })
    .waitFor();
  assert.equal(await demo.locator("ol > li").count(), 1);
  assert.equal(await demo.getByText("Find a bug on my docs site").count(), 0);
  assert.equal(
    await demo.getByText("Webhook guide links to a missing page").count(),
    0,
  );
  await demo
    .getByText("Navigate to https://docs.example.com", { exact: true })
    .click();
  assert(await demo.getByText("browser · navigate").isVisible());
  await demo.getByText("Inspect /guides/webhooks", { exact: true }).waitFor();
  assert.equal(await demo.locator("ol > li").count(), 2);
  assert.equal(
    await demo.locator("ol > li summary").first().textContent(),
    "Inspect /guides/webhooks",
  );
  assert.equal(await demo.locator("ol > li[aria-current=step]").count(), 1);
  assert.equal(
    await demo.locator("ol > li").first().getAttribute("aria-current"),
    "step",
  );
  assert(
    await demo
      .getByText("Navigate to https://docs.example.com", { exact: true })
      .isVisible(),
  );
  assert(await demo.getByText("browser · navigate").isVisible());
  assert.equal(
    await demo.getByRole("button", { name: "Skip to finding" }).count(),
    0,
  );
  await demo
    .getByRole("heading", { name: "Webhook guide links to a missing page" })
    .waitFor();
  assert.equal(await demo.locator("h2").count(), 1);
  assert.equal(await demo.locator("ol > li").count(), 5);
  assert(await demo.getByText("browser · navigate").last().isVisible());
  assert.deepEqual(await demo.locator("ol > li summary").allTextContents(), [
    "Inspect the 404 response",
    "Reopen the link in a new session",
    "Click “Verify signatures”",
    "Inspect /guides/webhooks",
    "Navigate to https://docs.example.com",
  ]);
  assert(
    await demo.evaluate(
      (element) =>
        element.querySelector("h2")!.getBoundingClientRect().top <
        element.querySelector("ol")!.getBoundingClientRect().top,
    ),
  );
  assert.equal(await page.evaluate(() => scrollY), 0);
  await page.setViewportSize({ width: 390, height: 844 });
  assert(
    await demo.evaluate(
      (element) => element.scrollWidth <= element.clientWidth,
    ),
  );
  await page.setViewportSize({ width: 1440, height: 900 });
  await demo.getByRole("button", { name: "Run again" }).click();
  await demo
    .getByText("Navigate to https://docs.example.com", { exact: true })
    .waitFor();
  await demo
    .getByRole("heading", { name: "Webhook guide links to a missing page" })
    .waitFor({ timeout: 15000 });
  assert.equal(await demo.locator("h2").count(), 1);
  assert.equal(await demo.locator("ol > li").count(), 5);
  assert.deepEqual(externalRequests, []);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  assert(
    await demo.evaluate(
      (element) => element.scrollWidth <= element.clientWidth,
    ),
  );

  const reduced = await browser.newPage({ reducedMotion: "reduce" });
  await reduced.goto(url);
  const reducedDemo = reduced.locator("#demo");
  await reducedDemo.getByRole("button", { name: "Run example" }).click();
  await reducedDemo
    .getByRole("heading", { name: "Webhook guide links to a missing page" })
    .waitFor();
  console.log("Homepage example: passed");
} finally {
  await browser.close();
}
