// Failures: the homepage copies something other than the prompt it shows; an
// agent link opens without the prompt, or with a broken one; clicking an agent
// link leaves the clipboard empty, so nothing happens when that agent isn't
// installed; a blocked clipboard still reports success; the eye is missing,
// overlaps the text, stays shut after a blink, moves when motion is reduced, or
// keeps drawing when nothing changes; the workspace crowds the first screen;
// phones show links
// to desktop agents; or an agent that reads the homepage can't find llms.txt,
// or finds one that lacks the facts it needs to answer.
//
//   bun run build && node test/homepage-ask-browser.ts
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { chromium, type BrowserContextOptions, type Page } from "playwright";
import { startProductionApp } from "../scripts/demo-snapshot.ts";
import { DEFAULT_TEST } from "../src/test-defaults.ts";
import { HOSTED_MARKUP_PERCENT } from "../src/pricing.ts";
import { checkPage } from "./ui-audit.ts";

const output = "test-results/homepage-ask";
await mkdir(output, { recursive: true });
const app = await startProductionApp();
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const checks: string[] = [];
const PROMPT =
  "Lux (luxagent.dev) finds bugs in web apps, APIs, MCP tools, and CLIs. See if it would be a good fit for anything I’m working on. If it is, what do you recommend setting up?";

async function homepage(options: BrowserContextOptions) {
  const context = await browser.newContext(options);
  const page = await context.newPage();
  await page.goto(app.origin);
  const ask = page.getByRole("group", { name: "Ask your agent" });
  await ask.getByRole("button", { name: "Copy prompt" }).waitFor();
  // The button works only after the page's code has loaded.
  await page.waitForLoadState("networkidle");
  return { context, page, ask };
}
declare global {
  interface Window {
    eyeFrames: number[];
  }
}
// The share of the eye's canvas that is drawn.
const cells = (page: Page) =>
  page.evaluate(() => {
    const canvas = document.querySelector("canvas")!;
    const { data } = canvas
      .getContext("2d")!
      .getImageData(0, 0, canvas.width, canvas.height);
    let drawn = 0;
    for (let index = 3; index < data.length; index += 4)
      if (data[index]) drawn++;
    return drawn / (data.length / 4);
  });
// Records that share on every frame for 700 ms.
function watchEye() {
  window.eyeFrames = [];
  const canvas = document.querySelector("canvas")!;
  const context = canvas.getContext("2d")!;
  const started = performance.now();
  requestAnimationFrame(function record() {
    const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
    let drawn = 0;
    for (let index = 3; index < data.length; index += 4)
      if (data[index]) drawn++;
    window.eyeFrames.push(drawn / (data.length / 4));
    if (performance.now() - started < 700) requestAnimationFrame(record);
  });
}
async function drawsWhileIdle() {
  let draws = 0;
  const original = CanvasRenderingContext2D.prototype.clearRect;
  CanvasRenderingContext2D.prototype.clearRect = function (...args) {
    draws++;
    return original.apply(this, args);
  };
  await new Promise((resolve) => setTimeout(resolve, 500));
  CanvasRenderingContext2D.prototype.clearRect = original;
  return draws;
}
const desktop = { viewport: { width: 1440, height: 900 } };
const phone = { viewport: { width: 390, height: 844 }, hasTouch: true };
const clipboard = ["clipboard-read", "clipboard-write"];

try {
  for (const [name, options] of Object.entries({ desktop, phone })) {
    const { context, page, ask } = await homepage({
      ...options,
      permissions: clipboard,
    });
    assert.equal(await ask.locator("p").innerText(), PROMPT);
    await page.screenshot({ path: `${output}/${name}.png` });
    const report = await checkPage(page, policy);
    await writeFile(`${output}/${name}.json`, JSON.stringify(report, null, 2));
    assert.deepEqual(report.findings, []);

    // Only the workspace's title bar shows on the first screen, and the eye
    // sits clear of the headline.
    const top = async (selector: string) =>
      (await page.locator(selector).boundingBox())!;
    const peek = options.viewport.height - (await top("#demo")).y;
    assert.ok(peek >= 20 && peek <= 60, `The workspace shows ${peek}px.`);
    const eye = await top("canvas");
    assert.ok(eye.y + eye.height < (await top("h1")).y);
    await page.waitForTimeout(800);
    const opened = await cells(page);
    assert.ok(opened > 0.2, `The eye fills ${opened} of its canvas.`);
    checks.push(`${name}: the eye is open above the text; the workspace waits`);
    assert.equal(
      await page.evaluate(
        () => document.documentElement.scrollWidth > innerWidth,
      ),
      false,
      "The page must not scroll sideways.",
    );

    await page.evaluate(watchEye);
    await ask.getByRole("button", { name: "Copy prompt" }).click();
    await page.getByRole("status").getByText("Prompt copied").waitFor();
    assert.equal(
      await page.evaluate(() => navigator.clipboard.readText()),
      PROMPT,
    );
    await page.waitForTimeout(700);
    const seen = await page.evaluate(() => window.eyeFrames);
    assert.ok(Math.min(...seen) < opened / 2, "The eye must blink.");
    assert.ok(Math.abs((await cells(page)) - opened) < 0.02);
    if (name === "desktop") {
      await page.mouse.move(100, 800);
      await page.waitForTimeout(1200);
      const left = await page.screenshot({ clip: eye });
      await page.mouse.move(1340, 800);
      await page.waitForTimeout(1200);
      assert.notDeepEqual(await page.screenshot({ clip: eye }), left);
    }
    // Nothing is moving, so nothing may draw.
    assert.equal(await page.evaluate(drawsWhileIdle), 0);
    checks.push(
      `${name}: copies exactly the prompt shown; the eye blinks, then rests`,
    );

    for (const [agent, scheme] of [
      ["Claude Code", "claude-cli://open?q="],
      ["Codex", "codex://new?prompt="],
    ] as const) {
      const link = ask.getByRole("link", { name: `Open in ${agent}` });
      if (name === "phone") {
        assert.equal(await link.count(), 0, `Phones can't open ${agent}.`);
        continue;
      }
      const href = (await link.getAttribute("href")) ?? "";
      assert.ok(href.startsWith(scheme), href);
      assert.equal(decodeURIComponent(href.slice(scheme.length)), PROMPT);
      await page.evaluate(() => navigator.clipboard.writeText(""));
      // Keep the test browser from handing the link to a real agent.
      await link.evaluate((element) =>
        element.addEventListener("click", (event) => event.preventDefault()),
      );
      await link.click();
      await page.waitForFunction(
        async (prompt) => (await navigator.clipboard.readText()) === prompt,
        PROMPT,
      );
      checks.push(`${name}: ${agent} link carries the prompt and copies it`);
    }
    await context.close();
  }

  {
    const { context, page, ask } = await homepage({
      ...desktop,
      reducedMotion: "reduce",
      permissions: clipboard,
    });
    await page.evaluate(() => {
      const original = CanvasRenderingContext2D.prototype.fillRect;
      CanvasRenderingContext2D.prototype.fillRect = function (...args) {
        document.body.dataset.drew = "true";
        return original.apply(this, args);
      };
    });
    await ask.getByRole("button", { name: "Copy prompt" }).click();
    await page.getByRole("status").getByText("Prompt copied").waitFor();
    assert.equal(
      await page.evaluate(() => document.body.dataset.drew),
      undefined,
    );
    checks.push("reduced motion: the eye stays open and still");
    await context.close();
  }

  {
    const { context, page, ask } = await homepage(desktop);
    await page.evaluate(() => {
      navigator.clipboard.writeText = () => Promise.reject(new Error("no"));
    });
    await ask.getByRole("button", { name: "Copy prompt" }).click();
    await page
      .getByRole("status")
      .getByText("The prompt is selected")
      .waitFor();
    assert.equal(
      await page.evaluate(() => getSelection()?.toString().trim()),
      PROMPT,
    );
    checks.push("blocked clipboard: says so and selects the prompt");

    // The path an agent takes: read the homepage, then follow its link.
    const href = await page
      .getByRole("link", { name: "For agents" })
      .getAttribute("href");
    const response = await fetch(new URL(href!, app.origin));
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /^text\/plain/);
    const text = await response.text();
    await writeFile(`${output}/llms.txt`, text);
    for (const fact of [
      "## Good fit",
      "## Not a good fit",
      "## What to set up first",
      `${DEFAULT_TEST.maxMinutes} minutes`,
      `$${(DEFAULT_TEST.maxCostCents / 100).toFixed(2)}`,
      `usage plus ${HOSTED_MARKUP_PERCENT}%`,
      "/mcp",
    ])
      assert.ok(text.includes(fact), `llms.txt must include: ${fact}`);
    assert.doesNotMatch(text, /undefined|NaN|\[object/);
    checks.push("agents: the homepage links to llms.txt, which has the facts");
    await context.close();
  }
} finally {
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        command: "bun run build && node test/homepage-ask-browser.ts",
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
console.log(`Homepage ask: ${checks.length} checks passed. See ${output}/.`);
