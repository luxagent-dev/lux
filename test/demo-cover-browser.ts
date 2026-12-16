// Failures: the committed copy of the homepage demo no longer matches the
// dashboard after a UI change; it shows another visitor's day, time zone,
// language, or month; it blocks clicks, focus, or screen readers from reaching
// the real demo; it stays up forever or hides before the real dashboard has
// drawn; or the homepage stops sending it, so visitors wait for the demo again.
//
// Fix a mismatch with: bun run build && node scripts/demo-snapshot.ts
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { chromium, type Page } from "playwright";
import {
  checkDemoSnapshot,
  DEMO_SNAPSHOT_PATH,
  startProductionApp,
} from "../scripts/demo-snapshot.ts";
import { checkPage } from "./ui-audit.ts";

const output = "test-results/demo-cover";
await mkdir(output, { recursive: true });
const app = await startProductionApp();
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const receipts: { case: string; result: string }[] = [];
try {
  const html = await readFile(DEMO_SNAPSHOT_PATH, "utf8");
  await checkDemoSnapshot(browser, app.origin, html);
  receipts.push({
    case: "committed copy against the real dashboard",
    result:
      "matches at 1178, 744, and 364 px wide, here and in Los Angeles, Kiritimati, and Kolkata",
  });

  for (const width of [390, 1440]) await homepage(width);
} finally {
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        command: "bun run build && node test/demo-cover-browser.ts",
        browser: browser.version(),
        checks: receipts,
      },
      null,
      2,
    ),
  );
  await browser.close();
  app.close();
}
console.log(`Demo cover: ${receipts.length} checks passed. See ${output}/.`);

// The homepage at one width: covered while the demo loads, then revealed.
async function homepage(width: number) {
  const page = await browser.newPage({
    colorScheme: "dark",
    viewport: { width, height: width < 600 ? 844 : 900 },
  });
  // Hold the demo's code so the copy is still covering it.
  let release = () => {};
  const held = new Promise<void>((done) => {
    release = done;
  });
  await page.route(
    (url) => url.pathname === "/demo",
    async (route) => {
      await held;
      await route.continue();
    },
  );
  const response = await page.goto(`${app.origin}/#demo`, {
    waitUntil: "commit",
  });
  assert.match(
    (await response?.text()) ?? "",
    /<iframe[^>]*srcdoc="&lt;!DOCTYPE html/i,
    "The homepage must send the copy in its HTML.",
  );
  const cover = page.locator('#demo iframe[aria-hidden="true"]');
  await cover.waitFor();
  assert.equal(await cover.getAttribute("inert"), "");
  assert.equal(
    await cover.evaluate((element) => {
      (element as HTMLIFrameElement).focus();
      return document.activeElement === element;
    }),
    false,
    "The copy must not take focus.",
  );
  assert.equal(
    await cover.evaluate((element) => getComputedStyle(element).pointerEvents),
    "none",
  );
  await cover
    .contentFrame()
    .locator('[data-ledger="line"]')
    .waitFor({ state: "attached" });
  assert.equal(await cover.isVisible(), true);
  const before = await audit(page, `covered-${width}`);
  receipts.push({
    case: `homepage at ${width} px before the demo loads`,
    result: `shows the copy, which takes no clicks or focus; ${known(before)}`,
  });

  release();
  const demo = page.locator('#demo iframe[src^="/demo"]');
  const frame = await (await demo.elementHandle())?.contentFrame();
  assert.ok(frame);
  await frame.waitForFunction(() => "luxDemoSettled" in window, undefined, {
    timeout: 60_000,
  });
  await cover.waitFor({ state: "hidden" });
  const box = await demo.boundingBox();
  assert.ok(box);
  const target = await page.evaluate(
    ({ x, y }) => document.elementFromPoint(x, y)?.getAttribute("src"),
    { x: box.x + box.width / 2, y: box.y + 40 },
  );
  const after = await audit(page, `revealed-${width}`);
  if (width <= 700) {
    // A phone shows a still preview, so the page scrolls past it. A button
    // opens the dashboard on its own page.
    assert.equal(target, null);
    assert.equal(
      await page
        .locator("#demo")
        .getByRole("link", { name: "Open the demo" })
        .getAttribute("href"),
      "/demo",
    );
    receipts.push({
      case: `homepage at ${width} px after the demo has drawn`,
      result: `hides the copy, and a button opens the dashboard; ${known(after)}`,
    });
  } else {
    // Clicks land in the real dashboard.
    assert.equal(target, "/demo?mode=dark");
    receipts.push({
      case: `homepage at ${width} px after the demo has drawn`,
      result: `hides the copy, and clicks reach the real dashboard; ${known(after)}`,
    });
  }
  await page.close();
}

function known(count: number) {
  return `no new UI policy findings (${count} existing ones: contrast cannot be measured over the background image, as on main)`;
}

// The homepage's text over its background image already reports contrast it
// cannot measure, on main too. Anything else is a new finding.
async function audit(page: Page, name: string) {
  const report = await checkPage(page, policy);
  await writeFile(`${output}/${name}.json`, JSON.stringify(report, null, 2));
  await page.screenshot({ path: `${output}/${name}.png` });
  const unmeasured = (finding: { rule?: string; message?: string }) =>
    finding.rule === "text-contrast" &&
    /could not be measured/.test(finding.message ?? "");
  assert.deepEqual(
    report.findings.filter((finding) => !unmeasured(finding)),
    [],
    `UI policy findings: ${output}/${name}.json`,
  );
  return report.findings.filter(unmeasured).length;
}
