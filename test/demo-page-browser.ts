// Failures: /demo stops opening on its own page; its dashboard never finishes
// drawing, throws, lists no findings until a click, or scrolls sideways; its
// other views stop opening; a new investigation loses its repository or opens a
// private one; the sample repository finding has no code; or another site can
// show it in a frame. Search and the design gallery lose their look
// (page-look.ts).
//
//   bun run build && node test/demo-page-browser.ts
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { previewUrl } from "../app/design/screens.ts";
import { chromium, type Page } from "playwright";
import { startProductionApp } from "./production-app.ts";
import { checkGalleryLook, checkSearchLook } from "./page-look.ts";

// Chrome can still click a display:contents label that swallows a Firefox tap.
async function checkLabels(page: Page) {
  const blocked = await page
    .locator("button .contents, a .contents")
    .evaluateAll((labels) =>
      labels
        .filter((label) => {
          const style = getComputedStyle(label);
          return style.display === "contents" && style.pointerEvents !== "none";
        })
        .map((label) => label.closest("button, a")?.outerHTML),
    );
  assert.deepEqual(
    blocked,
    [],
    "Boxless labels must pass taps to their controls",
  );
}

const output = "test-results/demo-page";
await mkdir(output, { recursive: true });
const app = await startProductionApp();
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const checks: string[] = [];
try {
  for (const width of [390, 1440]) {
    const page = await browser.newPage({
      colorScheme: "dark",
      hasTouch: width === 390,
      viewport: { width, height: width < 600 ? 844 : 900 },
    });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const response = await page.goto(`${app.origin}/demo`);
    assert.equal(response?.headers()["x-frame-options"], "DENY");
    await page.waitForFunction(() => "luxDemoSettled" in window, undefined, {
      timeout: 60_000,
    });
    // The findings load a moment after the page, without a click.
    const rows = page.locator(".finding-list-row[data-finding-id]");
    await rows.nth(3).waitFor({ timeout: 5_000 });
    assert.equal(await rows.count(), 4);
    await page.waitForFunction(() =>
      document.getAnimations().every((item) => item.playState !== "running"),
    );
    await page.screenshot({ path: `${output}/${width}.png` });
    checks.push(`${width}px: lists the findings on a first visit`);
    assert.equal(
      await page.evaluate(
        () => document.documentElement.scrollWidth > innerWidth,
      ),
      false,
      "The demo must not scroll sideways.",
    );
    checks.push(`${width}px: draws the dashboard`);

    await page.goto(`${app.origin}/demo#agents`);
    await page
      .getByRole("heading", { name: "Agents", exact: true })
      .first()
      .waitFor();
    if (width === 390) {
      await page.getByPlaceholder("Search agents").tap();
      const create = page.locator("#new-agent:visible");
      await checkLabels(page);
      await create.tap();
      await page.locator("#new-investigation").waitFor();
      checks.push(
        "390px: opens New investigation on the first tap after search",
      );

      await page.goto(app.origin + previewUrl("findings", "dark", "empty"));
      const start = page.locator("#first-repository-continue");
      await start.waitFor();
      await checkLabels(page);
      await start.tap();
      await page.locator("#first-repository-error").waitFor();

      // Disconnect only the in-memory demo installations to show empty Tests.
      await page.evaluate(async () => {
        const path = "/api/deployments/github";
        const { installations } = (await (await fetch(path)).json()) as {
          installations: { installation_id: number }[];
        };
        for (const installation of installations)
          await fetch(`${path}/installations/${installation.installation_id}`, {
            method: "DELETE",
          });
        location.hash = "checks";
      });
      const connect = page.getByRole("button", {
        name: "Connect GitHub",
        exact: true,
      });
      await connect.waitFor();
      await checkLabels(page);
      await connect.tap();
      await page
        .getByRole("heading", { name: "Test pull requests", exact: true })
        .waitFor();
      checks.push("390px: taps Continue and Connect GitHub on empty pages");

      await page.goto(app.origin + previewUrl("agent", "dark"));
      const result = page.getByRole("link", {
        name: "View result",
        exact: true,
      });
      await result.waitFor();
      await checkLabels(page);
      await result.tap();
      await page.waitForURL(/#run\//);
      checks.push("390px: follows View result on the first tap");
    }
    // A finding from a repository shows its code, not a screenshot.
    await page.goto(`${app.origin}/demo#findings`);
    await page
      .getByText("Editing an order applies its discount twice", { exact: true })
      .first()
      .click();
    await page.locator(".finding-code").first().waitFor();
    await page.getByRole("heading", { name: "Root cause" }).waitFor();
    assert.equal(
      await page.getByRole("heading", { name: "Screenshot" }).count(),
      0,
    );
    await page.screenshot({ path: `${output}/${width}-finding.png` });
    checks.push(`${width}px: shows a repository finding with its code`);

    // Checking that bug again reads the code. It replays no saved steps.
    await page.evaluate(async () => {
      const call = async (path: string, body?: unknown) =>
        (
          await fetch(
            path,
            body ? { method: "POST", body: JSON.stringify(body) } : {},
          )
        ).json();
      const { findings } = await call("/api/state");
      const bug = findings.find(
        (item: { title: string }) =>
          item.title === "Editing an order applies its discount twice",
      );
      const path = `/api/findings/${bug.id}/verify-fix`;
      const { revision, maxMinutes } = await call(path);
      const run = await call(path, { revision, maxMinutes });
      location.hash = `run/${run.id}`;
    });
    await page
      .getByRole("heading", { name: "Bug still in the code" })
      .waitFor({ timeout: 60_000 });
    await page.getByRole("heading", { name: "Fix check" }).waitFor();
    const checked = await page.locator("main").innerText();
    assert.doesNotMatch(checked, /saved steps|"field"|reproduces/);
    await page.screenshot({ path: `${output}/${width}-fix-check.png` });
    checks.push(`${width}px: checks a repository finding again`);

    // The full path of a new investigation, from the list to the saved agent.
    await page.goto(`${app.origin}/demo#agents`);
    await page.locator("#new-agent:visible").click();
    const form = page.locator("#new-investigation");
    await form.getByRole("button", { name: /acme\/billing/ }).click();
    await form.getByText("acme/billing is private.").waitFor();
    await form.getByRole("button", { name: "acme/docs" }).click();
    await form.getByLabel("Branch").selectOption("next");
    await page.screenshot({ path: `${output}/${width}-form.png` });
    await form.getByLabel("Run on", { exact: true }).selectOption("schedule");
    await form.getByRole("button", { name: "Schedule investigation" }).click();
    await form.waitFor({ state: "detached" });
    await page.getByRole("heading", { level: 1, name: "acme/docs" }).waitFor();
    const saved = await page.evaluate(async () => {
      const state = await (await fetch("/api/state")).json();
      return state.projects.map((item: { origin: string }) => item.origin);
    });
    assert(saved.includes("https://github.com/acme/docs"));
    assert(!saved.includes("https://github.com"));
    await page.screenshot({ path: `${output}/${width}-saved.png` });
    checks.push(`${width}px: saves a new investigation of a repository`);
    for (const theme of ["dark", "light"] as const) {
      await page.goto(`${app.origin}/demo?mode=${theme}#search`);
      await checkSearchLook(page);
      await page.screenshot({ path: `${output}/${width}-search-${theme}.png` });
      await page.goto(`${app.origin}/design?mode=${theme}`);
      await checkGalleryLook(page);
      await page.screenshot({ path: `${output}/${width}-design-${theme}.png` });
    }
    checks.push(`${width}px: search and the design gallery keep their look`);
    assert.deepEqual(errors, []);
    checks.push(`${width}px: opens another view`);
    await page.close();
  }
} finally {
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        command: "bun run build && node test/demo-page-browser.ts",
        browser: browser.version(),
        checks,
      },
      null,
      2,
    ),
  );
  await browser.close();
  app.close();
}
console.log(`Demo page: ${checks.length} checks passed. See ${output}/.`);
