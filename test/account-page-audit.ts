import assert from "node:assert/strict";
import type { Page } from "playwright";
import { checkPage } from "./typeface-audit.ts";
import { reviewUnmeasuredContrast } from "./ui-contrast.ts";

/**
 * The UI policy for pages in app/homepage/account-page.tsx: sign-in, sign-up,
 * and the pages emails open. They follow the homepage, so the fonts and sizes
 * come from the type table in DESIGN.md. Every other rule in the dashboard's
 * policy still applies, and the fonts must arrive and the page must fit.
 */
export async function checkAccountPage(page: Page, policy: object) {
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
    fonts: ["display", "ui"],
    fontSizes: [Math.max(0.875 * root, 13)],
    typeRules: [
      { selector: ".wordmark", sizes: [1.5 * root] },
      { selector: "h1", sizes: [(wide ? 2.5 : 2.25) * root] },
      {
        selector: "button, input",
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
