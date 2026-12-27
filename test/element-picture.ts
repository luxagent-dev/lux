import assert from "node:assert/strict";
import type { Locator } from "playwright";

// These pictures document a state the test already checked. A locator
// screenshot waits for consecutive animation frames before scrolling, even
// on a static page. Capture the same area in document coordinates instead.
export async function saveElementPicture(target: Locator, path: string) {
  try {
    await target.page().bringToFront();
    const clip = await target.evaluate(async (element) => {
      await document.fonts.ready;
      element.scrollIntoView({
        behavior: "instant",
        block: "nearest",
        inline: "nearest",
      });
      const box = element.getBoundingClientRect();
      if (
        !box.width ||
        !box.height ||
        getComputedStyle(element).visibility !== "visible"
      )
        return null;
      const x = Math.floor(box.left + scrollX);
      const y = Math.floor(box.top + scrollY);
      return {
        x,
        y,
        width: Math.ceil(box.right + scrollX) - x,
        height: Math.ceil(box.bottom + scrollY) - y,
      };
    });
    assert(clip, "The picture needs a visible element.");
    await target
      .page()
      .screenshot({ path, fullPage: true, clip, animations: "disabled" });
  } catch (cause) {
    throw new Error(`Could not save ${path}`, { cause });
  }
}
