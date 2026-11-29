import assert from "node:assert/strict";
import type { Page } from "playwright";

// Retain the checker's raw findings. This extra proof applies only when modal
// layering prevents an automatic contrast measurement, never to a failed ratio.
export async function reviewUnmeasuredContrast(
  page: Page,
  findings: { rule: string; status?: string; selector: string }[],
) {
  const proof = [];
  for (const finding of findings) {
    if (finding.rule !== "text-contrast" || finding.status !== "unresolved")
      continue;
    const measured = await page.locator(finding.selector).evaluate((el) => {
      const style = getComputedStyle(el),
        rect = el.getBoundingClientRect();
      const top = document.elementFromPoint(
        rect.left + Math.min(40, rect.width / 2),
        rect.top + Math.min(10, rect.height / 2),
      );
      let background = style.backgroundColor;
      for (let node: Element | null = el; node; node = node.parentElement) {
        const color = getComputedStyle(node).backgroundColor;
        if (color !== "rgba(0, 0, 0, 0)" && color !== "transparent") {
          background = color;
          break;
        }
      }
      // Let the browser convert CSS colors (including lab/oklch) to sRGB.
      // Parsing every computed color as rgb gives a false ratio for Kumo colors.
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const context = canvas.getContext("2d", { willReadFrequently: true })!;
      const colors = [style.color, background].map((color) => {
        context.clearRect(0, 0, 1, 1);
        context.fillStyle = color;
        context.fillRect(0, 0, 1, 1);
        const [r, g, b, alpha] = context.getImageData(0, 0, 1, 1).data;
        return [r!, g!, b!, alpha! / 255];
      });
      const opaque = colors.every((c) => c.length === 3 || c[3] === 1);
      const luminance = (c: number[]) =>
        c
          .slice(0, 3)
          .map((v) => {
            v /= 255;
            return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
          })
          .reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i]!, 0);
      const [a, b] = colors.map(luminance);
      let normal = true;
      for (let node: Element | null = el; node; node = node.parentElement) {
        const x = getComputedStyle(node);
        if (
          x.opacity !== "1" ||
          x.filter !== "none" ||
          x.mixBlendMode !== "normal" ||
          x.textShadow !== "none" ||
          x.backgroundImage !== "none"
        )
          normal = false;
      }
      return {
        foreground: style.color,
        background,
        opaque,
        normal,
        unobstructed: top === el || (!!top && el.contains(top)),
        ratio: (Math.max(a!, b!) + 0.05) / (Math.min(a!, b!) + 0.05),
      };
    });
    assert(
      measured.opaque &&
        measured.normal &&
        measured.unobstructed &&
        measured.ratio >= 4.5,
      JSON.stringify({ selector: finding.selector, ...measured }),
    );
    proof.push({ selector: finding.selector, ...measured });
  }
  return proof;
}
