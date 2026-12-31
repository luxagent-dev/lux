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
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await digits.waitFor({ state: "attached", timeout: 3000 });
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
} finally {
  await browser.close();
}
