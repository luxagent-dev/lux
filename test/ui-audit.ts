import type { Page } from "playwright";
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Resolve the locked local package; browser checks never install their tools.
const require = createRequire(import.meta.url);
const checker = await import(require.resolve("lintapple"));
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
      '.kumo-popover-popup, [role="dialog"], [role="menu"], [role="tooltip"]',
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
  return checker.checkPage(page, policy);
}
export const { expectUI } = await import(
  require.resolve("lintapple/playwright")
);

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
