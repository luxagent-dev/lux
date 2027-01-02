import type { Locator } from "playwright";

/** The least space between a window's edges and the text and controls in it.
 * The X is level with the text, and the square around it reaches past that. */
export const innerSpace = (window: Locator) =>
  window.evaluate((element) => {
    const edge = element.getBoundingClientRect();
    const boxes: DOMRect[] = [];
    const texts = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    while (texts.nextNode()) {
      if (!texts.currentNode.textContent?.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(texts.currentNode);
      boxes.push(...range.getClientRects());
    }
    for (const control of element.querySelectorAll(
      "button:not(.dialog-close), [role=checkbox]",
    ))
      boxes.push(control.getBoundingClientRect());
    return Math.min(
      ...boxes
        // Text for screen readers only is 1px wide.
        .filter((box) => box.width > 1 && box.height > 1)
        .flatMap((box) => [
          box.left - edge.left,
          edge.right - box.right,
          box.top - edge.top,
          edge.bottom - box.bottom,
        ]),
    );
  });
