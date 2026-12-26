import type { Page } from "playwright";
import { checkPage as checkAnyPage } from "./ui-audit.ts";

type Finding = { rule: string; actual: string };
type Face = { family: string; status: string };

/**
 * Next draws text in "<name> Fallback" until the real font arrives, and for
 * characters the real font lacks. That stand-in is the computer's own Arial,
 * which Linux doesn't have, so there the browser counts it as a failed font.
 * It is nobody's fault, as long as the real font "<name>" loaded.
 */
export function withoutStandIns<T extends Finding>(
  findings: T[],
  faces: Face[],
): T[] {
  const statuses = (family: string) =>
    faces.filter((face) => face.family === family).map((face) => face.status);
  return findings.filter(({ rule, actual }) => {
    const name = /^failed font (.+) Fallback$/.exec(actual)?.[1];
    if (rule !== "font-loading" || !name) return true;
    const real = statuses(name);
    return !real.includes("loaded") || real.includes("error");
  });
}

/** The page check, for pages in the fonts of app/homepage/typefaces.ts. */
export async function checkPage(page: Page, policy: unknown) {
  const report = await checkAnyPage(page, policy);
  const faces = await page.evaluate(() =>
    [...document.fonts].map(({ family, status }) => ({ family, status })),
  );
  return { ...report, findings: withoutStandIns(report.findings, faces) };
}
