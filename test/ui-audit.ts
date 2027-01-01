import type { Page } from "playwright";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Resolve the locked local package; browser checks never install their tools.
const require = createRequire(import.meta.url);
const checker = await import(require.resolve("lintapple"));

// The signed-in app sizes its text to the window, as the homepage does. Each
// policy size names a token's base value; on such a page the token's own value
// there counts as well.
const sizeTokens: Record<number, string[]> = {
  13: ["--text-sm", "--text-menu", "--text-console"],
  14: ["--text-md", "--text-console"],
  24: ["--text-2xl", "--text-page"],
};
type Policy = {
  fontSizes: number[];
  typeRules?: { selector: string; sizes: number[] }[];
};
export const auditViewports: { width: number; height: number }[] =
  checker.defaultPolicy.viewports;
export async function onPage<T>(page: Page, policy: T): Promise<T> {
  const values = await page.evaluate(() => {
    if (!document.querySelector(".lux-workspace")) return null;
    const probe = document.createElement("i");
    // Without this a page that animates everything answers with the old size.
    probe.style.transition = "none";
    probe.style.position = "fixed";
    document.body.append(probe);
    const read = (token: string) => {
      probe.style.fontSize = `var(${token})`;
      return parseFloat(getComputedStyle(probe).fontSize);
    };
    const sizes = Object.fromEntries(
      [
        "--text-sm",
        "--text-md",
        "--text-2xl",
        "--text-menu",
        "--text-console",
        "--text-page",
        "--text-title",
        "--text-answer",
      ].map((token) => [token, read(token)]),
    );
    probe.remove();
    return sizes;
  });
  const given = policy as Policy | undefined;
  if (!values || !given?.fontSizes) return policy;
  const grown = (sizes: number[]) => [
    ...new Set([
      ...sizes,
      ...sizes.flatMap((size) =>
        (sizeTokens[size] ?? []).map((token) => values[token]!),
      ),
    ]),
  ];
  return {
    ...given,
    fontSizes: grown(given.fontSizes),
    typeRules: [
      { selector: ".connect h2", sizes: [values["--text-answer"]!] },
      { selector: ".connect h3", sizes: [values["--text-console"]!] },
      {
        selector: ".connect-address input",
        sizes: [
          (page.viewportSize()?.width ?? 1024) < 1024
            ? 16
            : values["--text-console"]!,
        ],
      },
      { selector: ".finding-page h1", sizes: [values["--text-title"]!] },
      {
        selector: ".finding-page .finding-comparison p",
        sizes: [values["--text-answer"]!],
      },
      ...(given.typeRules ?? []).map((rule) => ({
        ...rule,
        sizes: grown(rule.sizes),
      })),
    ],
  } as T;
}
// The line around the page is painted over it and has no part in any text's
// background, but the checker cannot measure text below a painted layer.
async function withoutFrame<T>(page: Page, check: () => Promise<T>) {
  const show = (shown: boolean) =>
    page.evaluate((shown) => {
      const kept = document.adoptedStyleSheets.filter(
        (sheet) => !Reflect.get(sheet, "luxFrame"),
      );
      if (!shown) {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(".app-main::before { content: none !important }");
        Reflect.set(sheet, "luxFrame", true);
        kept.push(sheet);
      }
      document.adoptedStyleSheets = kept;
    }, shown);
  await show(false);
  try {
    return await check();
  } finally {
    await show(true).catch(() => {});
  }
}
// The app dims what a refresh is about to replace, on purpose and only while it
// says so. Text has its own colors again once the new data is there.
async function refreshed(page: Page) {
  await page.waitForFunction(() => {
    if (
      document.querySelector(
        [
          // Placeholders count too: the rows are about to arrive.
          ".finding-inbox-list > .finding-list.pending",
          '.finding-inbox-list[aria-busy="true"]',
          '.run-logs-list[aria-busy="true"]',
          ".overview-grid-layout[data-stale]",
        ].join(),
      )
    )
      return false;
    return [
      ...document.querySelectorAll(
        ".finding-inbox-list > .finding-list, .run-logs-list, .overview-grid-layout",
      ),
    ].every((element) => getComputedStyle(element).opacity === "1");
  });
}
export async function checkPage(
  page: Page,
  policy: unknown,
): Promise<{ findings: any[]; [key: string]: unknown }> {
  // Base UI starts popup transitions after paint. An empty animation list alone
  // can precede the transition, so also require its terminal attributes/scale.
  await page.waitForFunction(() => {
    const visible = (element: Element) => {
      const style = getComputedStyle(element);
      const box = element.getBoundingClientRect();
      return (
        style.display !== "none" &&
        style.visibility === "visible" &&
        box.width > 0 &&
        box.height > 0
      );
    };
    if (
      [
        ...document.querySelectorAll(
          "[data-starting-style], [data-ending-style]",
        ),
      ].some(visible)
    )
      return false;
    for (const popup of document.querySelectorAll(
      '.kumo-popover-popup, [role="dialog"], [role="alertdialog"], [role="menu"], [role="tooltip"]',
    )) {
      if (!visible(popup)) continue;
      const scale = getComputedStyle(popup).scale;
      if (
        scale !== "none" &&
        scale
          .split(" ")
          .some((value) => Math.abs(Number(value) - 1) > 0.0000001)
      )
        return false;
    }
    return document
      .getAnimations()
      .filter((animation) => {
        const target = (animation.effect as KeyframeEffect | null)?.target;
        return (
          (!target || visible(target)) &&
          Number.isFinite(
            Number(animation.effect?.getComputedTiming().iterations),
          )
        );
      })
      .every((animation) => animation.playState === "finished");
  });
  const clipped = await page
    .locator('[role="dialog"], [role="alertdialog"], [role="menu"]')
    .evaluateAll((elements) =>
      elements.flatMap((element) => {
        const box = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        if (
          !box.width ||
          !box.height ||
          style.visibility !== "visible" ||
          style.display === "none"
        )
          return [];
        return box.left < -1 ||
          box.top < -1 ||
          box.right > innerWidth + 1 ||
          box.bottom > innerHeight + 1
          ? [
              {
                role: element.getAttribute("role"),
                name: element.getAttribute("aria-label"),
                bounds: box.toJSON(),
              },
            ]
          : [];
      }),
    );
  assert.deepEqual(
    clipped,
    [],
    "Popups must fit inside the viewport after production CSS processing.",
  );
  return withoutFrame(page, async () => {
    const given = await onPage(page, policy);
    await refreshed(page);
    return checker.checkPage(page, given);
  });
}
const playwright = await import(require.resolve("lintapple/playwright"));
export const expectUI = async (
  page: Page,
  testInfo: unknown,
  policy: unknown,
) =>
  withoutFrame(page, async () => {
    const given = await onPage(page, policy);
    await refreshed(page);
    return playwright.expectUI(page, testInfo, given);
  });

export function profileUi(output: string) {
  const samples: { operation: string; elapsedMs: number; passed: boolean }[] =
    [];
  process.once("exit", () => {
    mkdirSync(output, { recursive: true });
    writeFileSync(
      join(output, "timings.json"),
      JSON.stringify({ samples }, null, 2) + "\n",
    );
  });
  return async <T>(operation: string, run: () => Promise<T>): Promise<T> => {
    const start = performance.now();
    let passed = false;
    try {
      const result = await run();
      passed = true;
      return result;
    } finally {
      samples.push({ operation, elapsedMs: performance.now() - start, passed });
    }
  };
}

// Closed states audit the full page. For an open menu or panel, keep only what is wrong
// inside it: the page behind it is inactive.
export async function insideOpenMenu<T extends { selector: string }>(
  page: Page,
  findings: T[],
): Promise<T[]> {
  const inside = await Promise.all(
    findings.map((finding) =>
      page.locator(finding.selector).evaluate(
        (element) =>
          !!element.closest('[role="menu"], .arc-popover') &&
          // Base UI's own markers for an open submenu.
          !element.matches("[data-base-ui-focus-guard]") &&
          !element.querySelector(":scope > span[aria-owns]"),
      ),
    ),
  );
  return findings.filter((_, index) => inside[index]);
}
