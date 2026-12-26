import assert from "node:assert/strict";
import type { Page } from "playwright";

// Retain the checker's raw findings. This extra proof applies only when modal
// layering prevents an automatic contrast measurement, never to a failed ratio.
export async function reviewUnmeasuredContrast(
  page: Page,
  findings: { rule: string; status?: string; selector: string }[],
  afterScroll?: (selector: string) => Promise<void>,
) {
  const proof = [];
  // The window, and any list that scrolls on its own.
  const positions = await page.evaluateHandle(() =>
    [...document.querySelectorAll("*")]
      .filter((element) => element.scrollTop || element.scrollLeft)
      .map((element) => ({
        element,
        left: element.scrollLeft,
        top: element.scrollTop,
      })),
  );
  try {
    for (const finding of findings) {
      if (finding.rule !== "text-contrast" || finding.status !== "unresolved")
        continue;
      // At larger zoom, fixed navigation can cover otherwise scrollable text.
      // Measure it where a user can read it; persistent overlap still fails below.
      // Text in a display: contents element is laid out by its nearest boxed
      // ancestor, such as a Kumo button's label inside the button.
      const target = page.locator(finding.selector);
      await target.evaluate((el) => {
        let boxed = el;
        while (boxed.getClientRects().length === 0 && boxed.parentElement)
          boxed = boxed.parentElement;
        boxed.scrollIntoView({
          block: "center",
          inline: "nearest",
          behavior: "instant",
        });
      });
      await afterScroll?.(finding.selector);
      const measured = await target.evaluate((el) => {
        let boxed = el;
        while (boxed.getClientRects().length === 0 && boxed.parentElement)
          boxed = boxed.parentElement;
        const style = getComputedStyle(el),
          rect = boxed.getBoundingClientRect();
        const top = document.elementFromPoint(
          rect.left + Math.min(40, rect.width / 2),
          rect.top + Math.min(10, rect.height / 2),
        );
        const backgrounds = [];
        for (let node: Element | null = el; node; node = node.parentElement) {
          const color = getComputedStyle(node).backgroundColor;
          if (color !== "rgba(0, 0, 0, 0)" && color !== "transparent")
            backgrounds.push(color);
        }
        // Let the browser convert CSS colors (including lab/oklch) to sRGB.
        // Parsing every computed color as rgb gives a false ratio for Kumo colors.
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 1;
        const context = canvas.getContext("2d", { willReadFrequently: true })!;
        for (const color of backgrounds.reverse()) {
          context.fillStyle = color;
          context.fillRect(0, 0, 1, 1);
        }
        const [red, green, blue, alpha] = context.getImageData(0, 0, 1, 1).data;
        const background = `rgba(${red}, ${green}, ${blue}, ${alpha! / 255})`;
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
          obstruction:
            top === boxed || boxed.contains(top)
              ? null
              : {
                  top: top?.outerHTML.slice(0, 180),
                  rect: rect.toJSON(),
                  list: el
                    .closest("[role=listbox]")
                    ?.getBoundingClientRect()
                    .toJSON(),
                  scroll: el.closest("[role=listbox]")?.scrollTop,
                  innerWidth,
                  scrollY,
                },
          foreground: style.color,
          background,
          opaque,
          normal,
          unobstructed: top === boxed || (!!top && boxed.contains(top)),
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
  } finally {
    await page.evaluate(() => scrollTo({ left: 0, top: 0 }));
    await positions.evaluate((saved) => {
      for (const { element, left, top } of saved)
        element.scrollTo({ left, top, behavior: "instant" });
    });
  }
  return proof;
}

// Kumo's display:contents labels have no measurable box. Prove that a label
// inherits its real control's text color, then measure that unobstructed control.
export async function reviewBoxlessControlContrast(
  page: Page,
  findings: { rule: string; status?: string; selector: string }[],
) {
  const contrastProof = [];
  const top = await page.evaluate(() => window.scrollY);
  try {
    for (const finding of findings) {
      if (finding.rule !== "text-contrast" || finding.status !== "unresolved")
        continue;
      const label = page.locator(finding.selector);
      const inherited = await label.evaluate((el) => {
        const style = getComputedStyle(el);
        return (
          !!el.parentElement?.matches("button,a[href]") &&
          style.display === "contents" &&
          style.color === getComputedStyle(el.parentElement).color &&
          style.opacity === "1" &&
          style.filter === "none" &&
          style.mixBlendMode === "normal" &&
          style.textShadow === "none" &&
          style.backgroundImage === "none"
        );
      });
      if (!inherited) continue;
      // Kumo's boxless label can be partly under mobile navigation while
      // scrolling. Bring its real button into view and measure that same
      // inherited text color with the existing opaque/unobstructed proof.
      const parent = finding.selector.slice(
        0,
        finding.selector.lastIndexOf(" > "),
      );
      await label
        .locator("..")
        .evaluate((button) =>
          button.scrollIntoView({ block: "center", behavior: "instant" }),
        );
      const measured = await reviewUnmeasuredContrast(page, [
        { ...finding, selector: parent },
      ]);
      contrastProof.push({
        selector: finding.selector,
        button: parent,
        measured,
      });
    }
  } finally {
    await page.evaluate(
      (top) => window.scrollTo({ top, behavior: "instant" }),
      top,
    );
  }
  return contrastProof;
}
