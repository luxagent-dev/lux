// Failure cases: a thumbnail drifts from its registered screen; previews reach
// real APIs; reset keeps edits; links lose state; late messages ready the wrong
// frame; a phone cannot open controls; unknown screens silently render another.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync, createWriteStream } from "node:fs";
import { spawn } from "node:child_process";
import { freePort } from "../scripts/local.ts";
import { generateThumbnails } from "../scripts/design-thumbnails.ts";
import { chromium } from "playwright";
import { screens, previewUrl } from "../app/design/screens.ts";
import { checkPage } from "./ui-audit.ts";

const directory = "test-results/design-explorer";
await mkdir(directory, { recursive: true });
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
let child: ReturnType<typeof spawn> | undefined;
let origin = process.env.LUX_DESIGN_URL;
if (!origin) {
  await generateThumbnails();
  origin = `http://127.0.0.1:${await freePort()}`;
  const log = createWriteStream(`${directory}/server.log`);
  child = spawn(
    process.execPath,
    [
      "node_modules/next/dist/bin/next",
      existsSync(".next/BUILD_ID") ? "start" : "dev",
      "-H",
      "127.0.0.1",
      "-p",
      new URL(origin).port,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  child.stdout?.pipe(log);
  child.stderr?.pipe(log);
}
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
const receipts: unknown[] = [];
try {
  browser = await chromium.launch();
  const deadline = Date.now() + 60_000;
  while (true) {
    try {
      if (
        (await fetch(`${origin}/design`, { signal: AbortSignal.timeout(1000) }))
          .ok
      )
        break;
    } catch {
      /* Wait for the owned server. */
    }
    if (
      Date.now() > deadline ||
      (child?.exitCode !== null && child?.exitCode !== undefined)
    )
      throw new Error(
        `Design server did not start. See ${directory}/server.log.`,
      );
    await new Promise((done) => setTimeout(done, 200));
  }
  const manifest = await fetch(`${origin}/design/screens.json`).then((r) =>
    r.json(),
  );
  assert.equal(manifest.screens.length, screens.length);
  for (const width of [390, 1440])
    for (const mode of ["light", "dark"] as const) {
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
      await page
        .getByLabel("Section", { exact: true })
        .selectOption("Settings");
      assert.equal(await page.locator(".design-section").count(), 1);
      await page
        .getByLabel("Section", { exact: true })
        .selectOption("All screens");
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
      await page.getByLabel("State", { exact: true }).selectOption("empty");
      await page
        .frameLocator("iframe")
        .locator('[data-design-ready="true"][data-design-state="empty"]')
        .waitFor();
      await page.frameLocator("iframe").locator("#quickstart-form").waitFor();
      await page.getByLabel("State", { exact: true }).selectOption("populated");
      await page
        .frameLocator("iframe")
        .locator('[data-design-ready="true"][data-design-state="populated"]')
        .waitFor();
      await page.frameLocator("iframe").locator("#new-agent").click();
      await page.frameLocator("iframe").getByRole("dialog").waitFor();
      await page.getByRole("button", { name: "Reset preview" }).click();
      await page
        .frameLocator("iframe")
        .locator('[data-design-ready="true"]')
        .waitFor();
      assert.equal(
        await page.frameLocator("iframe").getByRole("dialog").count(),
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
      await page.reload();
      await page
        .frameLocator("iframe")
        .locator('[data-design-ready="true"]')
        .waitFor();
      await page
        .getByRole("link", { name: "All screens", exact: true })
        .click();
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
        flow: "browse, search, open, change state, interact, reset, copy, reload, return",
        realApiRequests: api,
      });
      await page.close();
    }
  // Every screen and declared state must open at both sizes and themes.
  for (const width of [390, 1440])
    for (const mode of ["light", "dark"] as const) {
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
  const originalName = await page
    .frameLocator("iframe")
    .locator("#f-name")
    .inputValue();
  await page
    .frameLocator("iframe")
    .locator("#f-name")
    .fill("Renamed sample agent");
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
  await page.getByRole("alert").getByText("Preview could not load.").waitFor();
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
        { type: "lux-design-failed", screen: "agents", error: "Late message" },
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
  if (child?.exitCode === null) {
    child.kill("SIGTERM");
    const force = setTimeout(() => child?.kill("SIGKILL"), 5000);
    await new Promise<void>((done) => child.once("close", () => done()));
    clearTimeout(force);
  }
}
function deviceOpposite(width: number) {
  return width === 390 ? "Desktop" : "Phone";
}
console.log(
  `Design explorer: ${receipts.length} cases passed. Evidence: ${directory}`,
);
