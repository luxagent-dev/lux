// Failures: theme controls are missing on phones; saved choices are ignored on
// reload or first paint; OS changes overwrite a chosen mode; URL pins go stale;
// switching in a preview loses the current screen or its entered text.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { chromium, type Page, type FrameLocator } from "playwright";
import { checkPage } from "./ui-audit.ts";
import { startDesignServer } from "./design-server.ts";

const output = "test-results/theme-switch";
await mkdir(output, { recursive: true });
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const app = await startDesignServer(output);
const origin = app.origin;
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
const receipts: unknown[] = [];
async function choose(page: Page | FrameLocator, label: string) {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  if ("viewportSize" in page) {
    const width = page.viewportSize()?.width;
    const current = await page.locator("html").getAttribute("data-mode");
    const report = await checkPage(page, policy);
    await writeFile(
      `${output}/settings-${width}-${current}.json`,
      JSON.stringify(report, null, 2),
    );
    assert.deepEqual(report.findings, []);
    await page.screenshot({
      path: `${output}/settings-${width}-${current}.png`,
    });
  }
  const action = page
    .getByRole("menuitem", { name: label, exact: true })
    .or(page.getByRole("button", { name: label, exact: true }));
  const mobileLabel = action.locator(".mobile-menu-row > span");
  if (await mobileLabel.count()) {
    const box = await mobileLabel.boundingBox();
    assert.ok(
      box && box.width > 100 && box.height < 32,
      "The theme action must fit on one readable line.",
    );
  }
  await action.click();
}
async function mode(page: Page, expected: string) {
  await page.waitForFunction(
    ([value, background]) =>
      document.documentElement.dataset.mode === value &&
      getComputedStyle(document.body).backgroundColor === background,
    [expected, expected === "dark" ? "rgb(17, 17, 19)" : "rgb(250, 250, 250)"],
  );
}
try {
  browser = await chromium.launch();
  const cold = await browser.newPage({ colorScheme: "light" });
  let release = () => {};
  const hydration = new Promise<void>((done) => {
    release = done;
  });
  await cold.route("**/_next/static/**/*.js*", async (route) => {
    await hydration;
    await route.continue();
  });
  try {
    await cold.goto(`${origin}/design?mode=light`, { waitUntil: "commit" });
    const dark = cold.getByRole("button", { name: "Dark", exact: true });
    await dark.waitFor();
    assert.equal(
      await dark.isDisabled(),
      true,
      "The switch must wait until the page can handle a click.",
    );
    release();
    await dark.click();
    await mode(cold, "dark");
    receipts.push({
      case: "first click after a cold load",
      result: "disabled until ready, then switches to dark",
    });
  } finally {
    release();
    await cold.close();
  }
  for (const width of [390, 1440]) {
    const page = await browser.newPage({
      viewport: { width, height: 960 },
      colorScheme: "light",
      reducedMotion: "reduce",
      hasTouch: width === 390,
    });
    await page.goto(`${origin}/demo#agents`);
    await page.getByRole("heading", { name: "Agents", exact: true }).waitFor();
    await choose(page, "Use dark mode");
    await mode(page, "dark");
    const report = await checkPage(page, policy);
    await writeFile(
      `${output}/workspace-${width}-dark.json`,
      JSON.stringify(report, null, 2),
    );
    assert.deepEqual(report.findings, []);
    await page.reload();
    await mode(page, "dark");
    await page.emulateMedia({ colorScheme: "dark" });
    await page.emulateMedia({ colorScheme: "light" });
    await mode(page, "dark");
    await choose(page, "Use light mode");
    await mode(page, "light");
    await page.goto(`${origin}/demo#agents`);
    await mode(page, "light");
    await page.emulateMedia({ colorScheme: "dark" });
    await mode(page, "light");
    await choose(page, "Use system theme");
    await mode(page, "dark");
    await page.emulateMedia({ colorScheme: "light" });
    await mode(page, "light");
    await page.goto(`${origin}/design?mode=light`);
    await page.getByRole("button", { name: "Dark", exact: true }).click();
    await mode(page, "dark");
    await page.emulateMedia({ colorScheme: "dark" });
    await page.emulateMedia({ colorScheme: "light" });
    await mode(page, "dark");
    await page.locator('[data-thumbnail="agents"]').click();
    await page.locator('[data-preview-state="ready"]').waitFor();
    await page
      .frameLocator("iframe")
      .getByRole("searchbox", { name: "Search", exact: true })
      .fill("Checkout");
    await page.getByRole("button", { name: "Light", exact: true }).click();
    await page.waitForFunction(
      () =>
        document.querySelector<HTMLIFrameElement>("iframe")?.contentDocument
          ?.documentElement.dataset.mode === "light",
    );
    assert.equal(
      await page
        .frameLocator("iframe")
        .locator("html")
        .getAttribute("data-mode"),
      "light",
    );
    assert.equal(
      await page
        .frameLocator("iframe")
        .getByRole("searchbox", { name: "Search", exact: true })
        .inputValue(),
      "Checkout",
    );
    await choose(page.frameLocator("iframe"), "Use dark mode");
    await mode(page, "dark");
    assert.equal(
      await page
        .frameLocator("iframe")
        .getByRole("searchbox", { name: "Search", exact: true })
        .inputValue(),
      "Checkout",
    );
    await page.goto(`${origin}/design/preview?screen=agents&mode=light`);
    await page.locator('[data-design-ready="true"]').waitFor();
    await page
      .getByRole("searchbox", { name: "Search", exact: true })
      .fill("Checkout");
    await choose(page, "Use dark mode");
    await mode(page, "dark");
    assert.equal(
      await page
        .getByRole("searchbox", { name: "Search", exact: true })
        .inputValue(),
      "Checkout",
    );
    await page.screenshot({ path: `${output}/preview-${width}-dark.png` });
    receipts.push({
      width,
      cases:
        "switch, reload, persisted choice, system override, gallery, standalone preview, preserved input",
      result: "passed",
    });
    await page.close();
  }
  const blocked = await browser.newPage({ colorScheme: "light" });
  await blocked.addInitScript(() =>
    Object.defineProperty(window, "localStorage", {
      get() {
        throw new DOMException("Storage disabled", "SecurityError");
      },
    }),
  );
  await blocked.goto(`${origin}/demo#agents`);
  await blocked.getByRole("heading", { name: "Agents", exact: true }).waitFor();
  await choose(blocked, "Use dark mode");
  await mode(blocked, "dark");
  await blocked.reload();
  await mode(blocked, "dark");
  await blocked.close();
  receipts.push({
    case: "blocked browser storage",
    result: "URL choice still works and reloads in dark mode",
  });
} finally {
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        command: "bun run build && bun run test:theme",
        cases: receipts,
      },
      null,
      2,
    ),
  );
  await browser?.close();
  await app.close();
}
console.log(`Theme switching: ${receipts.length} viewport flows passed.`);
