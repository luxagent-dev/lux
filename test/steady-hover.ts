import assert from "node:assert/strict";
import { chromium, type Locator } from "playwright";

// Headless Chromium hides scrollbars. Desktop users with always-visible
// scrollbars see layout shift when a tooltip overflows a scroll area.
export const launchWithScrollbars = () =>
  chromium.launch({ ignoreDefaultArgs: ["--hide-scrollbars"] });

// Hover just inside the control's right edge and require the hover to hold.
// A tooltip that adds a scrollbar shifts the control out from under the
// pointer, hides itself, and repeats every frame.
export async function assertSteadyHover(control: Locator, frames = 30) {
  const box = await control.boundingBox();
  assert.ok(box, "Control is not visible.");
  const page = control.page();
  await page.mouse.move(box.x + box.width - 3, box.y + box.height / 2);
  const states = await control.evaluate(async (element, frames) => {
    const states: boolean[] = [];
    for (let frame = 0; frame < frames; frame++) {
      await new Promise((done) => requestAnimationFrame(done));
      states.push(element.matches(":hover"));
    }
    return states;
  }, frames);
  assert.deepEqual(new Set(states), new Set([true]), "Hover did not hold.");
  return states.length;
}
