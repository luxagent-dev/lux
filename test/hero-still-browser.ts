// Failures: a character or color on the hero's floor changes where Lux's pointer
// is not. Each frame of a whole lap is drawn a second time from where the frame
// before it was drawn, both without the light, the selection and the pointer.
// Whatever differs then has changed by itself, and it must be in the one line that
// the tip is leaving, and in the column that the pointer is over. Or the browser's
// font for code is too wide, and the end of a line is cut off.
//
//   bun run build && node test/hero-still-browser.ts
import assert from "node:assert/strict";
import { startProductionApp } from "./production-app.ts";
import { desktop, launchSiteBrowser, phone } from "./site-browser.ts";

const app = await startProductionApp();
const browser = await launchSiteBrowser();
/** Seconds, more than the longest lap. */
const LAP = 14.5;
const FPS = 60;

type Result = {
  frames: number;
  changing: number;
  farthest: number;
  outside: number;
  /** The lines of code, and those that end outside their column. */
  lines: number;
  cut: string[];
};
declare global {
  interface Window {
    heroStep(ms: number): void;
    heroResult: Result;
  }
}

/** Runs before the page: time goes by hand, and every frame is compared with the one before. */
function watch() {
  const waiting = new Map<number, FrameRequestCallback>();
  let id = 0;
  let now = 1000;
  window.requestAnimationFrame = (run) => (waiting.set(++id, run), id);
  window.cancelAnimationFrame = (which) => void waiting.delete(which);
  window.heroStep = (ms) => {
    now += ms;
    const all = [...waiting.values()];
    waiting.clear();
    for (const run of all) run(now);
  };
  const gl = WebGL2RenderingContext.prototype;
  const names = new WeakMap<WebGLUniformLocation, string>();
  const places: Record<string, WebGLUniformLocation> = {};
  const locate = gl.getUniformLocation;
  gl.getUniformLocation = function (program, name) {
    const place = locate.call(this, program, name);
    if (place) {
      names.set(place, name);
      places[name] = place;
    }
    return place;
  };
  const values: Record<string, number[]> = {};
  const one = gl.uniform1f;
  gl.uniform1f = function (place, x) {
    if (place) values[names.get(place)!] = [x];
    one.call(this, place, x);
  };
  const four = gl.uniform4f;
  gl.uniform4f = function (place, ...all) {
    if (place) values[names.get(place)!] = all;
    four.call(this, place, ...all);
  };
  const result: Result = {
    frames: 0,
    changing: 0,
    farthest: 0,
    outside: 0,
    lines: 0,
    cut: [],
  };
  const write = CanvasRenderingContext2D.prototype.fillText;
  CanvasRenderingContext2D.prototype.fillText = function (text, x, y) {
    const { a, e } = this.getTransform();
    result.lines++;
    if (e + a * (x + this.measureText(text).width) > this.canvas.width + 0.5)
      result.cut.push(text);
    write.call(this, text, x, y);
  };
  window.heroResult = result;
  let before: Uint32Array | null = null;
  let camera = 0;
  const draw = gl.drawArrays;
  gl.drawArrays = function (mode, first, count) {
    const { width, height } = this.canvas;
    const picture = (travelled: number) => {
      one.call(this, places.travelled!, travelled);
      one.call(this, places.held!, 0);
      four.call(this, places.light!, -1e5, -1e5, 1, 1);
      four.call(this, places.pointer!, -1e5, -1e5, 28, 1);
      draw.call(this, mode, first, count);
      const bytes = new Uint8Array(width * height * 4);
      this.readPixels(
        0,
        0,
        width,
        height,
        this.RGBA,
        this.UNSIGNED_BYTE,
        bytes,
      );
      return new Uint32Array(bytes.buffer);
    };
    const travelled = values.travelled![0]!;
    const pointer = values.pointer!;
    const light = values.light!;
    if (before?.length === width * height) {
      const again = picture(camera);
      const ratio = values.ratio![0]!;
      const tip = [pointer[0]!, pointer[1]!] as const;
      let changed = false;
      for (let i = 0; i < again.length; i++) {
        if (again[i] === before[i]) continue;
        changed = true;
        const x = ((i % width) + 0.5) / ratio;
        const y = (height - Math.floor(i / width) - 0.5) / ratio;
        const middle = width / ratio / 2;
        const spread = values.spread![0]!;
        const depth = values.depth![0]!;
        const columnAt = (x: number, y: number) =>
          Math.floor(((x - middle) / y / spread + values.middle![0]!) / 512);
        if (columnAt(x, y) !== columnAt(...tip)) result.outside++;
        // on the ground, in lines ahead or back
        const down = Math.abs(depth / y - depth / tip[1]) / 39.385;
        result.farthest = Math.max(result.farthest, down);
      }
      result.frames++;
      if (changed) result.changing++;
    }
    before = picture(travelled);
    camera = travelled;
    one.call(this, places.travelled!, travelled);
    one.call(this, places.held!, values.held![0]!);
    four.call(
      this,
      places.light!,
      ...(light as [number, number, number, number]),
    );
    four.call(
      this,
      places.pointer!,
      ...(pointer as [number, number, number, number]),
    );
    draw.call(this, mode, first, count);
  };
}

try {
  for (const { width, height } of [desktop.viewport, phone.viewport]) {
    const page = await browser.newPage({ viewport: { width, height } });
    await page.addInitScript(watch);
    await page.goto(app.origin);
    await page.locator('[data-hero-background="drawn"]').waitFor();
    const { frames, changing, farthest, outside, lines, cut } =
      await page.evaluate(
        ([seconds, fps]) => {
          for (let i = 0; i <= seconds! * fps!; i++)
            window.heroStep(1000 / fps!);
          return window.heroResult;
        },
        [LAP, FPS],
      );
    console.log(
      `${width}px: ${frames} frames, ${changing} with a change, at most ${farthest.toFixed(2)} lines from the tip`,
    );
    assert.ok(lines > 100);
    assert.deepEqual(cut, [], `${width}px: the column cuts off code`);
    assert.ok(frames >= LAP * FPS - 2);
    assert.ok(changing > 10 && changing < frames / 2);
    assert.equal(outside, 0, `${width}px: another column changes`);
    assert.ok(farthest < 1.2, `${width}px: another line changes`);
    await page.close();
  }
} finally {
  await browser.close();
  app.close();
}
