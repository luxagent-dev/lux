// Exercise the shipped wheel without a server, authentication, or synthetic page data.
import assert from "node:assert/strict";
import { build } from "esbuild";
import { chromium } from "playwright";

const { outputFiles } = await build({
  bundle: true,
  write: false,
  outfile: "readout.js",
  jsx: "automatic",
  define: { "process.env.NODE_ENV": '"production"' },
  stdin: {
    resolveDir: process.cwd(),
    loader: "tsx",
    contents: `
    import {createRoot} from "react-dom/client";
    import {flushSync} from "react-dom";
    import {Readout} from "./web/uiarc/animated-counter/animated-counter";
    const root=createRoot(document.querySelector("button"));
    window.show=(value,text)=>flushSync(()=>root.render(<Readout value={value} text={text}/>));
  `,
  },
});
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
try {
  const page = await browser.newPage();
  await page.clock.install({ time: new Date("2026-01-01") });
  await page.clock.pauseAt(new Date("2026-01-01T00:00:01Z"));
  await page.setContent('<button style="user-select:text"></button>');
  for (const file of outputFiles) {
    if (file.path.endsWith(".css"))
      await page.addStyleTag({ content: file.text });
    else await page.addScriptTag({ content: file.text });
  }
  const show = async (value: number, text: string) => {
    await page.evaluate(
      ([v, t]) => Reflect.get(window, "show")(v, t),
      [value, text],
    );
    assert.equal(await page.locator("button").textContent(), text);
    assert.equal(
      await page.getByRole("button", { name: text, exact: true }).count(),
      1,
    );
    assert.equal(
      await page.evaluate(() => {
        const selection = window.getSelection()!;
        selection.selectAllChildren(document.querySelector("button")!);
        return selection.toString();
      }),
      text,
    );
  };
  const wheels = page.locator("[aria-hidden=true] > span");
  const offset = () =>
    page
      .locator('[data-face="9"]')
      .first()
      .evaluate((el) => new DOMMatrix(getComputedStyle(el).transform).m42);
  await show(999.9, "$999.90");
  assert.equal(await wheels.count(), 0);
  await show(1000, "$1,000.00");
  await page.clock.runFor(32);
  assert.equal(await wheels.count(), 4);
  assert.ok((await offset()) < 0);
  assert.match(
    await wheels.first().evaluate((el) => getComputedStyle(el).filter),
    /^blur/,
  );
  const before = await offset();
  await show(999.9, "$999.90");
  await page.clock.runFor(80);
  assert.ok((await offset()) > before);
  await page.clock.runFor(300);
  assert.equal(await wheels.count(), 0);
  // Reverse before the upwards wheel reaches 5. Turning from the previous
  // target (8) would still move upwards from the visible position.
  await show(1, "1");
  await page.clock.runFor(300);
  await show(8, "8");
  await page.clock.runFor(32);
  await show(5, "5");
  await page.clock.runFor(80);
  const face = await page
    .locator("[data-face]")
    .evaluateAll((nodes) =>
      nodes.findIndex((node) => Number(getComputedStyle(node).opacity) > 0.5),
    );
  assert.ok(face === 0 || face >= 6, String(face));
  await page.clock.runFor(300);
  await show(999.9, "$999.90");
  await page.clock.runFor(300);
  await show(999.91, "$999.91");
  await page.clock.runFor(32);
  assert.equal(await wheels.count(), 1);
  const digits = page.locator("button > span > span").first();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await digits.waitFor({ state: "detached", timeout: 3000 });
  await show(91.25, "91.25 ms");
  assert.equal(await wheels.count(), 0);
  await page.evaluate(() => {
    const media = matchMedia("(prefers-reduced-motion: reduce)");
    media.addEventListener(
      "change",
      () => (document.body.dataset.motion = "on"),
      { once: true },
    );
  });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page
    .locator("body[data-motion=on]")
    .waitFor({ state: "attached", timeout: 3000 });
  await page.clock.runFor(300);
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({ width, height: 500 });
    const bounds = await page.locator("button").boundingBox();
    await show(91.26, "91.26 ms");
    await page.clock.runFor(64);
    const during = await page.locator("button").boundingBox();
    assert.ok(bounds && during);
    assert.equal(during.height, bounds.height);
    assert.ok(Math.abs(during.width - bounds.width) < 0.1);
    assert.equal(await wheels.count(), 1);
    assert.ok(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    );
    await page.clock.runFor(300);
    await show(91.25, "91.25 ms");
    await page.clock.runFor(300);
  }
  // Fractional advances accumulate differently across individually wrapped
  // digits. Compare the settled run with native text at the exact same origin.
  await page.addStyleTag({
    content:
      "button {font: 500 24px/32px Arial; font-variant-numeric:tabular-nums; width:360px; height:64px; text-align:left; padding:0 12px; border:0; background:white}",
  });
  for (const amount of [899.99, 1250.15, 900.02, 1234.56]) {
    await show(amount, "$" + amount.toLocaleString("en-US"));
    await page.clock.runFor(32);
  }
  await page.clock.runFor(400);
  await page.evaluate(() => getSelection()?.removeAllRanges());
  assert.equal(await wheels.count(), 0);
  const capture = () =>
    page.screenshot({ clip: { x: 8, y: 8, width: 360, height: 64 } });
  const settled = await capture();
  await page.locator("button").evaluate((button) => {
    button.textContent = "$1,234.56";
  });
  assert.ok(
    settled.equals(await capture()),
    "Settled digits should match native text pixel for pixel",
  );
} finally {
  await browser.close();
}
