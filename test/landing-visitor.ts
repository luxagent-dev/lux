import assert from "node:assert/strict";
import { chromium, type Page } from "playwright";
import sharp from "sharp";
import { performanceNext } from "./performance-next.ts";
import { checkPage, uiPolicy } from "./ui-audit.mjs";
const app = await performanceNext(".");
const browser = await chromium.launch({ channel: "chrome" });
function photo(name: string, data: Buffer) {
  const pieces = data.toString("base64").match(/.{1,5500}/g)!;
  for (const [n, part] of pieces.entries())
    console.log("PICTURE", name, n, pieces.length, part);
}
const luminance = (rgb: number[]) =>
  rgb
    .map((v) => v / 255)
    .map((x) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4))
    .reduce((v, x, i) => v + x * [0.2126, 0.7152, 0.0722][i]!, 0);
const ratio = (a: number[], b: number[]) => {
  const x = luminance(a),
    y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};
async function inspect(page: Page, selector: string) {
  const node = page.locator(selector);
  return node.evaluate((el) => {
    const b = el.getBoundingClientRect(),
      s = getComputedStyle(el);
    const canvas = document.createElement("canvas").getContext("2d")!;
    canvas.fillStyle = s.color;
    canvas.fillRect(0, 0, 1, 1);
    const color = Array.from(canvas.getImageData(0, 0, 1, 1).data);
    const parents = [];
    for (let x: Element | null = el; x; x = x.parentElement) {
      const style = getComputedStyle(x);
      if (
        style.opacity !== "1" ||
        style.clipPath !== "none" ||
        style.maskImage !== "none" ||
        style.overflow !== "visible"
      )
        parents.push([
          x.tagName,
          x.className.toString().slice(0, 45),
          style.opacity,
          style.overflow,
          style.clipPath,
          style.maskImage.slice(0, 45),
        ]);
    }
    return {
      text: el.textContent?.trim().replace(/\s+/g, " ").slice(0, 64),
      tag: el.tagName,
      cls: el.className.toString().slice(0, 80),
      label: el.getAttribute("aria-label"),
      title: el.getAttribute("title"),
      hidden: !!el.closest("[aria-hidden=true]"),
      color,
      size: s.fontSize,
      weight: s.fontWeight,
      x: b.x,
      y: b.y,
      w: b.width,
      h: b.height,
      parents,
    };
  });
}
try {
  console.log("CHROME", browser.version());
  const page = await browser.newPage({
    viewport: { width: 390, height: 900 },
    colorScheme: "light",
  });
  await page.route(app.clerkIssuer + "/**", (r) => r.abort());
  await page.goto(app.origin + "/home", { waitUntil: "networkidle" });
  const link = page.getByRole("link", {
    name: "See the test run",
    exact: true,
  });
  await link.waitFor();
  const { findings } = await checkPage(page, uiPolicy);
  photo("page", await page.screenshot({ fullPage: true }));
  await page.keyboard.press("Tab");
  console.log(
    "FOCUS",
    await page
      .locator(":focus")
      .evaluate((el) => [
        el.textContent,
        el.getBoundingClientRect().top,
        el.getBoundingClientRect().bottom,
      ]),
  );
  photo("skip", await page.screenshot());
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.reload({ waitUntil: "networkidle" });
  await link.waitFor();
  const others = findings.filter((f) =>
    ["viewport-bounds", "content-clipping", "label-consistency"].includes(
      f.rule,
    ),
  );
  for (const [index, f] of others.entries())
    console.log(
      "DETAIL",
      index,
      f.rule,
      JSON.stringify(await inspect(page, f.selector)),
    );
  const contrast = findings.filter((f) => f.rule === "text-contrast");
  console.log("TOTAL", contrast.length);
  for (const [i, f] of contrast.entries()) {
    const target = page.locator(f.selector);
    if ((await target.count()) !== 1) {
      console.log("OFFSCREEN", i, "not unique");
      continue;
    }
    if (i === 4) {
      console.log(
        "PROOF",
        i,
        await target.evaluate((el) => [
          getComputedStyle(el).color,
          getComputedStyle(el.parentElement!).backgroundColor,
        ]),
      );
    }
    if ([101, 104, 107, 110, 113].includes(i)) {
      console.log("REPLAY", i, await target.textContent());
      if (await target.evaluate((el) => !!el.closest("li button"))) {
        await target.click();
        await page.mouse.move(0, 0);
        await page.waitForFunction(
          (sel) =>
            document
              .querySelector(sel)
              ?.closest("button")
              ?.getAttribute("aria-current") === "step",
          f.selector,
        );
      }
    }
    await target.evaluate((el) =>
      el.scrollIntoView({
        block: "center",
        inline: "nearest",
        behavior: "instant",
      }),
    );
    await target.evaluate(async (el) => {
      for (let x: Element | null = el; x; x = x.parentElement)
        await Promise.all(
          x
            .getAnimations()
            .filter((a) => a.effect?.getComputedTiming().iterations === 1)
            .map((a) => a.finished.catch(() => {})),
        );
    });
    const info = await inspect(page, f.selector);
    const textBoxes = await target.evaluate((el) =>
      Array.from(el.childNodes)
        .filter((n) => n.nodeType === Node.TEXT_NODE && n.textContent?.trim())
        .flatMap((n) => {
          const r = document.createRange();
          r.selectNodeContents(n);
          return Array.from(r.getClientRects(), (a) => a.toJSON());
        }),
    );
    const x0 = Math.max(0, Math.floor(info.x)),
      y0 = Math.max(0, Math.floor(info.y)),
      x1 = Math.min(390, Math.ceil(info.x + info.w)),
      y1 = Math.min(900, Math.ceil(info.y + info.h));
    if (x1 <= x0 || y1 <= y0) {
      console.log("OFFSCREEN", i, JSON.stringify(info));
      continue;
    }
    const clip = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
    const sample = async (color: string) =>
      sharp(
        await page.screenshot({
          clip,
          style:
            f.selector +
            "{ -webkit-text-fill-color:" +
            color +
            " !important; }",
        }),
      )
        .removeAlpha()
        .raw()
        .toBuffer();
    const black = await sample("black"),
      white = await sample("white"),
      bg = await sample("transparent");
    let strongest = 0,
      minimum = 22,
      light: number[] = [],
      ink: number[] = [];
    const opacity = info.parents.reduce(
      (a: number, p: string[]) => a * Number(p[2]),
      1,
    );
    const alpha = (opacity * info.color[3]!) / 255;
    for (let k = 0; k < black.length; k += 3) {
      const px = x0 + ((k / 3) % (x1 - x0)),
        py = y0 + Math.floor(k / 3 / (x1 - x0));
      if (
        textBoxes.length &&
        !textBoxes.some(
          (t) => px >= t.left && px < t.right && py >= t.top && py < t.bottom,
        )
      )
        continue;
      const diff = Math.min(
        ...[0, 1, 2].map((n) => white[k + n]! - black[k + n]!),
      );
      strongest = Math.max(strongest, diff);
      if (diff < 30) continue;
      const ground = Array.from(bg.subarray(k, k + 3));
      const fg = ground.map((c, n) => c * (1 - alpha) + info.color[n]! * alpha);
      const r = ratio(ground, fg);
      if (r < minimum) {
        minimum = r;
        light = ground;
        ink = fg;
      }
    }
    const limit = f.expected.includes("3:1") ? 3 : 4.5;
    console.log(
      "COLOR",
      i,
      minimum,
      limit,
      strongest,
      JSON.stringify([
        info.text,
        ink,
        light,
        info.color,
        info.size,
        info.weight,
        info.parents,
      ]),
    );
    if (minimum < limit) photo("contrast-" + i, await page.screenshot());
  }
  await page.evaluate(() => scrollTo({ top: 0, behavior: "instant" }));
  const slow = page.getByRole("button", {
    name: "A slow payment looks failed",
  });
  await slow.scrollIntoViewIfNeeded();
  console.log("PROOF", "slow", await slow.ariaSnapshot());
  photo("slow", await page.screenshot());
  await link.click();
  await page
    .getByRole("region", { name: "Product" })
    .getByText("Open the same link as someone else", { exact: true })
    .waitFor();
  const example = await checkPage(page, uiPolicy);
  photo("example", await page.screenshot({ fullPage: true }));
  for (const [i, f] of example.findings
    .filter((f) => f.rule === "icon-button-tooltip")
    .entries()) {
    const el = page.locator(f.selector);
    console.log("TOOLTIP", i, JSON.stringify(await inspect(page, f.selector)));
    await el
      .hover({ timeout: 3000 })
      .catch((e) => console.log("HOVER", i, String(e).slice(0, 220)));
    const tip = await el.getAttribute("data-tip");
    if (tip)
      await page.waitForFunction(
        (selector) =>
          getComputedStyle(document.querySelector(selector)!, "::after")
            .opacity === "1",
        f.selector,
      );
    console.log(
      "TIPS",
      i,
      await el.evaluate((el) => [
        el.getAttribute("aria-label"),
        getComputedStyle(el, "::after").content,
        getComputedStyle(el, "::after").visibility,
        el.getAttribute("title"),
      ]),
    );
    photo("tooltip-" + i, await page.screenshot());
  }
  assert(contrast.length > 0);
} finally {
  await browser.close();
  await app.close();
}
