import assert from "node:assert/strict";
import type { Locator } from "playwright";

const luminance = (color: number[]) => {
  const [r, g, b] = color.map((value) => {
    const part = value / 255;
    return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
/** Text on a control's own solid background, at the 4.5:1 minimum. */
export async function readable(control: Locator) {
  const colors = await control.evaluate((element) => {
    const canvas = document.createElement("canvas").getContext("2d")!;
    const rgb = (color: string) => {
      canvas.clearRect(0, 0, 1, 1);
      canvas.fillStyle = color;
      canvas.fillRect(0, 0, 1, 1);
      return [...canvas.getImageData(0, 0, 1, 1).data];
    };
    const style = getComputedStyle(element);
    return [rgb(style.color), rgb(style.backgroundColor)];
  });
  assert.equal(colors[1]![3], 255, "The control has no solid background");
  const [light, dark] = colors.map(luminance).sort((a, b) => b - a);
  const ratio = (light! + 0.05) / (dark! + 0.05);
  assert(ratio >= 4.5, `The control is ${ratio.toFixed(2)}:1`);
}
