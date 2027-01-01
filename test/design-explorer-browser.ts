// Failure cases: a thumbnail drifts from its registered screen; previews reach
// real APIs; reset keeps edits; links lose state; late messages ready the wrong
// frame; a phone cannot open controls; unknown screens silently render another;
// the way back or to the next screen is missing or loses the list's filters;
// a phone opens a desktop-width preview without asking for one.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { startDesignServer } from "./design-server.ts";
import { chromium } from "playwright";
import { screens, previewUrl } from "../app/design/screens.ts";
import { checkPage } from "./ui-audit.ts";
import { caseValues } from "../scripts/test-cases.mjs";

const directory = "test-results/design-explorer";
await mkdir(directory, { recursive: true });
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const app = await startDesignServer(directory);
const origin = app.origin;
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
const receipts: unknown[] = [];
const widths = caseValues("width", [390, 1440]);
const themes = caseValues("theme", ["light", "dark"] as const);
try {
  browser = await chromium.launch();
  const manifest = await fetch(`${origin}/design/screens.json`).then((r) =>
    r.json(),
  );
  assert.equal(manifest.screens.length, screens.length);
  for (const width of widths)
    for (const mode of themes) {
      const page = await browser.newPage({
        viewport: { width, height: 960 },
        colorScheme: mode,
        reducedMotion: "reduce",
        hasTouch: width === 390,
        isMobile: width === 390,
        permissions: ["clipboard-read", "clipboard-write"],
      });
      const api: string[] = [];
      page.on("request", (request) => {
        if (new URL(request.url()).pathname.startsWith("/api/"))
          api.push(request.url());
      });
      await page.goto(
        `${origin}/design?mode=${mode}&device=${width === 390 ? "phone" : "desktop"}`,
      );
      await page
        .getByRole("heading", { name: "Screens", exact: true })
        .waitFor();
      await page.locator('[data-thumbnail="agents"] img').waitFor();
      for (const image of await page.locator("[data-thumbnail] img").all()) {
        await image.scrollIntoViewIfNeeded();
        await image.evaluate((element) => {
          if (!(element instanceof HTMLImageElement))
            throw new Error("Expected a thumbnail image.");
          return element.decode();
        });
      }
      await page.evaluate(() => window.scrollTo(0, 0));
      const galleryReport = await checkPage(page, policy);
      await writeFile(
        `${directory}/gallery-${width}-${mode}.json`,
        JSON.stringify(galleryReport, null, 2),
      );
      assert.deepEqual(galleryReport.findings, []);
      await page.screenshot({
        path: `${directory}/gallery-${width}-${mode}.png`,
        fullPage: true,
      });
      await page
        .getByRole("textbox", { name: "Search screens" })
        .fill("Agents");
      await page
        .getByRole("textbox", { name: "Search screens" })
        .fill("no matching screen");
      await page.getByRole("heading", { name: "No screens found" }).waitFor();
      assert.deepEqual((await checkPage(page, policy)).findings, []);
      await page.getByRole("button", { name: "Clear filters" }).click();
      const sections = page.getByRole("group", { name: "Section" });
      await sections.getByRole("button", { name: /^Settings/ }).click();
      assert.equal(await page.locator(".design-section").count(), 1);
      await sections.getByRole("button", { name: /^All/ }).click();
      await page
        .getByRole("textbox", { name: "Search screens" })
        .fill("Agents");
      if (width === 390) await page.locator('[data-thumbnail="agents"]').tap();
      else {
        await page.locator('[data-thumbnail="agents"]').focus();
        await page.keyboard.press("Enter");
      }
      const frame = page.frameLocator('iframe[title="Agents preview"]');
      await frame.locator('[data-design-ready="true"]').waitFor();
      await frame
        .getByRole("heading", { name: "Agents", exact: true })
        .waitFor();
      assert.equal(
        await frame.locator("html").evaluate(() => innerWidth),
        width === 390 ? 390 : 1440,
      );
      await page.getByRole("button", { name: deviceOpposite(width) }).click();
      await page
        .frameLocator("iframe")
        .locator('[data-design-ready="true"]')
        .waitFor();
      assert.equal(
        await page
          .frameLocator("iframe")
          .locator("html")
          .evaluate(() => innerWidth),
        width === 390 ? 1440 : 390,
      );
      await page
        .getByRole("button", {
          name: width === 390 ? "Phone" : "Desktop",
          exact: true,
        })
        .click();
      await page
        .frameLocator("iframe")
        .locator('[data-design-ready="true"]')
        .waitFor();
      await chooseState(page, "Empty");
      await page
        .frameLocator("iframe")
        .locator('[data-design-ready="true"][data-design-state="empty"]')
        .waitFor();
      await page.frameLocator("iframe").locator("#first-repository").waitFor();
      await chooseState(page, "Populated");
      await page
        .frameLocator("iframe")
        .locator('[data-design-ready="true"][data-design-state="populated"]')
        .waitFor();
      await page.frameLocator("iframe").locator("#new-agent").click();
      await page.frameLocator("iframe").locator(".agent-create").waitFor();
      await page.getByRole("button", { name: "Reset preview" }).click();
      await page
        .frameLocator("iframe")
        .locator('[data-design-ready="true"]')
        .waitFor();
      assert.equal(
        await page.frameLocator("iframe").locator(".agent-create").count(),
        0,
      );
      await page.getByRole("button", { name: "Copy link" }).click();
      await page
        .getByRole("status")
        .filter({ hasText: "Link copied" })
        .waitFor();
      const detailReport = await checkPage(page, policy);
      await writeFile(
        `${directory}/preview-${width}-${mode}.json`,
        JSON.stringify(detailReport, null, 2),
      );
      assert.deepEqual(detailReport.findings, []);
      await page.screenshot({
        path: `${directory}/preview-${width}-${mode}.png`,
      });
      await chooseState(page, "Empty");
      await page.screenshot({
        path: `${directory}/state-menu-${width}-${mode}.png`,
      });
      await page.getByRole("combobox", { name: "State" }).click();
      const stateMenu = await checkPage(page, policy);
      await writeFile(
        `${directory}/state-menu-${width}-${mode}.json`,
        JSON.stringify(stateMenu, null, 2),
      );
      // While a Kumo Select menu is open, axe reports its hidden focus guards
      // and cannot resolve its aria-controls ID. These come from Kumo, not this
      // page; the report is kept for review. Any other finding fails.
      assert.ok(
        stateMenu.findings.every((finding) =>
          ["aria-hidden-focus", "aria-valid-attr-value"].includes(
            finding.sourceRule,
          ),
        ),
        JSON.stringify(stateMenu.findings),
      );
      await page.screenshot({
        path: `${directory}/state-menu-open-${width}-${mode}.png`,
      });
      // Escape closes the menu without leaving the screen.
      await page.keyboard.press("Escape");
      await page.getByRole("listbox").waitFor({ state: "detached" });
      await page.getByRole("heading", { name: "Agents", level: 1 }).waitFor();
      await page.getByRole("button", { name: "Next screen" }).click();
      await page.getByRole("heading", { name: "Runs", level: 1 }).waitFor();
      await page
        .frameLocator('iframe[title="Runs preview"]')
        .locator('[data-design-ready="true"]')
        .waitFor();
      await page.getByRole("button", { name: "Previous screen" }).click();
      await page.getByRole("heading", { name: "Agents", level: 1 }).waitFor();
      await page.reload();
      await page
        .frameLocator("iframe")
        .locator('[data-design-ready="true"]')
        .waitFor();
      if (width === 390)
        await page.getByRole("link", { name: "Screens", exact: true }).tap();
      else await page.keyboard.press("Escape");
      await page
        .getByRole("heading", { name: "Screens", exact: true })
        .waitFor();
      assert.equal(
        await page
          .getByRole("textbox", { name: "Search screens" })
          .inputValue(),
        "Agents",
      );
      assert.deepEqual(api, []);
      receipts.push({
        width,
        mode,
        flow: "browse, search, open, change state, interact, reset, copy, step to the next screen and back, reload, return",
        realApiRequests: api,
      });
      await page.close();
    }
  // Every screen and declared state must open at both sizes and themes.
  for (const width of widths)
    for (const mode of themes) {
      const preview = await browser.newPage({
        viewport: { width, height: 960 },
        colorScheme: mode,
        reducedMotion: "reduce",
      });
      const requests: string[] = [];
      preview.on("request", (request) => {
        if (new URL(request.url()).pathname.startsWith("/api/"))
          requests.push(request.url());
      });
      const errors: string[] = [];
      preview.on("pageerror", (error) => errors.push(error.message));
      preview.on("console", (message) => {
        if (message.text().startsWith("Demo has no answer for"))
          errors.push(message.text());
      });
      for (const screen of screens)
        for (const state of screen.states) {
          await preview.goto(origin + previewUrl(screen.id, mode, state));
          await preview.locator('[data-design-ready="true"]').waitFor();
          assert.equal(
            await preview.locator("[data-design-failed]").count(),
            0,
          );
          assert.deepEqual(errors, [], `${screen.id} ${state}`);
          if (screen.id === "agents" && state !== "populated")
            await preview.screenshot({
              path: `${directory}/agents-${state}-${width}-${mode}.png`,
            });
          receipts.push({
            screen: screen.id,
            state,
            width,
            mode,
            result: "ready",
          });
        }
      assert.deepEqual(requests, []);
      await preview.close();
      console.log(`Verified previews at ${width}px in ${mode}.`);
    }
  // Without a chosen size, narrow screens open the phone preview so a phone
  // never scales a desktop-width app; an explicit choice is kept.
  for (const [width, expected] of [
    [390, 390],
    [1440, 1440],
  ] as const) {
    // These flows do not vary by theme. One theme case owns them.
    if (!widths.includes(width) || !themes.includes("light")) continue;
    const sized = await browser.newPage({
      viewport: { width, height: 844 },
      reducedMotion: "reduce",
      hasTouch: width === 390,
      isMobile: width === 390,
    });
    await sized.goto(`${origin}/design?screen=usage`);
    const frame = sized.frameLocator(
      'iframe[title="Usage and billing preview"]',
    );
    await frame.locator('[data-design-ready="true"]').waitFor();
    assert.equal(
      await frame.locator("html").evaluate(() => innerWidth),
      expected,
    );
    if (width === 390) {
      await sized.getByRole("button", { name: "Desktop", exact: true }).tap();
      await sized
        .frameLocator("iframe")
        .locator('[data-design-ready="true"]')
        .waitFor();
      assert.equal(new URL(sized.url()).searchParams.get("device"), "desktop");
      await sized.reload();
      await sized
        .frameLocator("iframe")
        .locator('[data-design-ready="true"]')
        .waitFor();
      assert.equal(
        await sized
          .frameLocator("iframe")
          .locator("html")
          .evaluate(() => innerWidth),
        1440,
      );
    }
    receipts.push({
      width,
      flow: "open a screen without a chosen size",
      previewWidth: expected,
    });
    await sized.close();
  }
  // The remaining flows use one desktop page.
  if (widths.includes(1440) && themes.includes("light")) {
    const page = await browser.newPage({
      viewport: { width: 1440, height: 960 },
      reducedMotion: "reduce",
    });
    // Mutations belong to this frame. Reset must discard saved sample edits.
    await page.goto(`${origin}/design?screen=edit-agent`);
    await page
      .frameLocator("iframe")
      .locator('[data-design-ready="true"]')
      .waitFor();
    const openName = () =>
      page
        .frameLocator("iframe")
        .locator("#editor")
        .getByRole("button", { name: /^Agent name: / })
        .click();
    await openName();
    const originalName = await page
      .frameLocator("iframe")
      .locator("#f-name")
      .inputValue();
    await page
      .frameLocator("iframe")
      .locator("#f-name")
      .fill("Renamed sample agent");
    await page.frameLocator("iframe").locator("#f-name").press("Escape");
    await page.frameLocator("iframe").locator("#save-editor").click();
    await page
      .frameLocator("iframe")
      .getByRole("heading", { name: "Renamed sample agent", exact: true })
      .waitFor();
    await page.getByRole("button", { name: "Reset preview" }).click();
    await page
      .frameLocator("iframe")
      .locator('[data-design-ready="true"]')
      .waitFor();
    await openName();
    assert.equal(
      await page.frameLocator("iframe").locator("#f-name").inputValue(),
      originalName,
    );
    receipts.push({ flow: "save a sample edit, reset, restore original data" });
    // A failed frame must be recoverable, and settled attempts ignore late data.
    await page.route("**/design/preview?**", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: '<!doctype html><script>parent.postMessage({type:"lux-design-failed",screen:"agents",error:"Preview could not load."},location.origin)</script>',
      }),
    );
    await page.goto(`${origin}/design?screen=agents`);
    await page
      .getByRole("alert")
      .getByText("Preview could not load.")
      .waitFor();
    const failureReport = await checkPage(page, policy);
    await writeFile(
      `${directory}/preview-failure.json`,
      JSON.stringify(failureReport, null, 2),
    );
    assert.deepEqual(failureReport.findings, []);
    await page.unroute("**/design/preview?**");
    await page.getByRole("button", { name: "Retry preview" }).click();
    await page.locator('[data-preview-state="ready"]').waitFor();
    await page
      .frameLocator("iframe")
      .locator('[data-design-ready="true"]')
      .waitFor();
    await page
      .frameLocator("iframe")
      .locator("html")
      .evaluate(() =>
        parent.postMessage(
          {
            type: "lux-design-failed",
            screen: "agents",
            error: "Late message",
          },
          location.origin,
        ),
      );
    await page.evaluate(
      () =>
        new Promise<void>((done) =>
          requestAnimationFrame(() => requestAnimationFrame(() => done())),
        ),
    );
    assert.equal(await page.locator(".design-error").count(), 0);
    receipts.push({ flow: "failed frame, retry, ignore a late message" });
    await page.goto(`${origin}/design?screen=missing`);
    await page.getByRole("heading", { name: "Screen not found" }).waitFor();
    await page.close();
  }
} finally {
  await writeFile(
    `${directory}/receipt.json`,
    JSON.stringify(
      {
        command: "bun run build && bun run test:design",
        expected:
          "The gallery and all registered previews work without real API requests.",
        cases: receipts,
      },
      null,
      2,
    ),
  );
  await browser?.close();
  await app.close();
}
async function chooseState(
  page: Awaited<ReturnType<NonNullable<typeof browser>["newPage"]>>,
  name: string,
) {
  await page.getByRole("combobox", { name: "State" }).click();
  await page.getByRole("option", { name, exact: true }).click();
}
function deviceOpposite(width: number) {
  return width === 390 ? "Desktop" : "Phone";
}
console.log(
  `Design explorer: ${receipts.length} cases passed. Evidence: ${directory}`,
);
