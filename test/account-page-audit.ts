import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import type { Page } from "playwright";
import { checkPage } from "./typeface-audit.ts";
import { reviewUnmeasuredContrast } from "./ui-contrast.ts";

/**
 * The UI policy for pages in app/homepage/account-page.tsx: sign-in, sign-up,
 * and the pages emails open. They follow the homepage, so the fonts and sizes
 * come from the type table in DESIGN.md. Every other rule in the dashboard's
 * policy still applies, and the fonts must arrive and the page must fit.
 */
export async function checkAccountPage(
  page: Page,
  policy: { exceptions: object[] },
) {
  const { root, width, sideways, missing } = await page.evaluate(async () => {
    await document.fonts.ready;
    const loaded = [...document.fonts]
      .filter((font) => font.status === "loaded")
      .map((font) => font.family);
    return {
      root: parseFloat(getComputedStyle(document.documentElement).fontSize),
      width: innerWidth,
      sideways: document.documentElement.scrollWidth > innerWidth,
      missing: ["display", "ui"].filter((family) => !loaded.includes(family)),
    };
  });
  assert.deepEqual(missing, [], "The homepage's fonts must load.");
  assert.equal(sideways, false, "The page must not scroll sideways.");
  // The root size follows the window, so each rem is measured, not assumed.
  const wide = width >= 1024;
  const report = await checkPage(page, {
    ...policy,
    exceptions: [
      ...policy.exceptions,
      {
        selector: ".bar-skip",
        rules: ["viewport-bounds"],
        reason: "The skip link waits above the screen until it has focus.",
      },
      {
        selector: ".bar-burger",
        rules: ["icon-button-tooltip"],
        reason:
          "The menu button is only on narrow screens. It has a name for screen readers.",
      },
    ],
    fonts: ["display", "ui", "sans"],
    fontSizes: [Math.max(0.875 * root, 13)],
    typeRules: [
      // The bar above the form and the row under it have sizes of their own.
      { selector: ".wordmark", sizes: [1.375 * root] },
      { selector: ".bar-skip, footer p, footer a", sizes: [root] },
      { selector: ".bar-link, .bar-start", sizes: [Math.max(root, 16)] },
      { selector: "h1", sizes: [(wide ? 2.5 : 2.25) * root] },
      // Who or what an approval is about.
      { selector: "[data-subject]", sizes: [root] },
      {
        selector: "button, input, select",
        sizes: [wide ? Math.max(0.9375 * root, 13) : 16],
      },
    ],
  });
  const contrastProof = await reviewUnmeasuredContrast(page, report.findings);
  const measured = new Set(contrastProof.map((item) => item.selector));
  return {
    ...report,
    contrastProof,
    failures: report.findings.filter(
      (finding) => !measured.has(finding.selector),
    ),
  };
}

/** Checks and saves the page at desktop and phone width, as `file`-1440 and so on. */
export async function auditAccountPage(
  page: Page,
  policy: { exceptions: object[] },
  file: string,
) {
  for (const [width, height] of [
    [390, 844],
    [1440, 960],
  ] as const) {
    await page.setViewportSize({ width, height });
    const { failures, ...report } = await checkAccountPage(page, policy);
    await page.screenshot({ path: `${file}-${width}.png` });
    await writeFile(`${file}-${width}.json`, JSON.stringify(report, null, 2));
    assert.deepEqual(failures, [], `${file}-${width}`);
  }
}
