import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { chromium } from "playwright";
import { reviewUnmeasuredContrast } from "./ui-contrast.ts";
import { checkPage } from "./ui-audit.ts";

// A text button scrolled above its container is not an icon-only button.
// Keep a visible bad icon button beside a valid one to preserve detection.
const output = "test-results/ui-audit-scroll";
await mkdir(output, { recursive: true });
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const fixture = `<!doctype html><html lang="en"><title>Agent access</title>
<style>
body { margin: 24px; font: 13px system-ui; background: white; color: #171717; }
h1 { position: absolute; top: 0; left: 16px; font-size: 24px; }
.frame { position: fixed; top: 24px; left: 16px; right: 16px; height: 600px; overflow: hidden; background: white; }
section { margin-top: 77px; height: 400px; overflow: auto; padding: 16px; }
button { display: inline-flex; align-items: center; min-width: 44px; height: 44px; font: inherit; margin-right: 8px; }
button span { display: contents; }
.space { height: 420px; }
[role=tooltip] { display: none; }
</style><div class="frame"><h1>Agent access</h1><section aria-label="Agent connections">
<button id="clipped"><span>Connect this device</span></button><div class="space"></div>
<button id="text">Review</button>
<button id="invalid" aria-label="Disconnect"><svg width="16" height="16"><path d="M2 2L14 14M14 2L2 14" stroke="currentColor"/></svg></button>
<button id="valid" aria-label="More actions" data-ui-tooltip="help"><svg width="16" height="16"><path d="M2 8H14" stroke="currentColor"/></svg></button>
<span id="help" role="tooltip">More actions</span></section></div></html>`;
await writeFile(`${output}/fixture.html`, fixture);
await writeFile(`${output}/policy.json`, JSON.stringify(policy, null, 2));
const browser = await chromium.launch();
const failures: unknown[] = [];
try {
  const labelPage = await browser.newPage();
  await labelPage.setContent(`
    <button style="position: relative; background: white; color: black">
      <span style="display: contents; pointer-events: none"><span id="label">Save view</span></span>
      <span id="cover" hidden style="position: absolute; inset: 0; background: white"></span>
    </button>`);
  const findings = [
    { rule: "text-contrast", status: "unresolved", selector: "#label" },
  ];
  assert.equal((await reviewUnmeasuredContrast(labelPage, findings)).length, 1);
  await labelPage
    .locator("#cover")
    .evaluate((cover) => cover.removeAttribute("hidden"));
  await assert.rejects(
    reviewUnmeasuredContrast(labelPage, findings),
    /"unobstructed":false/,
  );
  await labelPage.close();
  for (const width of [390, 1440]) {
    for (const colorScheme of ["light", "dark"] as const) {
      for (let repeat = 0; repeat < 2; repeat++) {
        const context = await browser.newContext({
          viewport: { width, height: 844 },
          colorScheme,
          deviceScaleFactor: 2,
        });
        try {
          const page = await context.newPage();
          await page.setContent(fixture);
          const geometry = await page.evaluate(() => {
            const scrollport = document.querySelector("section")!;
            scrollport.scrollTop = 127;
            return {
              scrollport: scrollport.getBoundingClientRect().toJSON(),
              clipped: document
                .querySelector("#clipped")!
                .getBoundingClientRect()
                .toJSON(),
            };
          });
          assert(geometry.clipped.top < geometry.scrollport.top);
          assert(geometry.clipped.bottom < geometry.scrollport.top);
          const report = await checkPage(page, policy);
          const file = `${output}/${width}-${colorScheme}-${repeat}`;
          await writeFile(
            `${file}.json`,
            JSON.stringify({ geometry, report }, null, 2),
          );
          await page.screenshot({ path: `${file}.png` });
          const icons = report.findings.filter(
            (finding) => finding.rule === "icon-button-tooltip",
          );
          if (
            icons.length !== 1 ||
            !icons[0].selector.endsWith("button:nth-of-type(3)")
          )
            failures.push({ width, colorScheme, repeat, icons });
        } finally {
          await context.close();
        }
      }
    }
  }
  assert.deepEqual(failures, []);
} finally {
  await browser.close();
}
