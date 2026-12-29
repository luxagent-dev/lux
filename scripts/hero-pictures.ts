// Draws the still pictures of the hero from the built homepage: the ones that show where WebGL is
// missing, and the one in link previews. Run it after a change to the hero:
//   bun run build && node scripts/hero-pictures.ts
import { writeFile } from "node:fs/promises";
import { chromium } from "playwright";
import { startProductionApp } from "../test/production-app.ts";

const app = await startProductionApp();
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
// The preview has only the headline and the drawing, at the size of the picture.
const PREVIEW = `
  .bar, .hero-ctas { display: none !important; }
  .hero-copy { height: 14.5rem !important; padding-top: 4.25rem !important; }
  .hero-title { font-size: 3.875rem !important; line-height: 4.125rem !important; }
  html { font-size: 16px !important; }`;

// The buttons reach a little below the top of the drawing, and must not be in its still pictures.
const DRAWING = ".hero-copy { visibility: hidden !important; }";

async function open(
  width: number,
  height: number,
  deviceScaleFactor: number,
  style = "",
) {
  const page = await browser.newPage({
    viewport: { width, height },
    deviceScaleFactor,
    reducedMotion: "reduce",
  });
  await page.goto(app.origin);
  await page.addStyleTag({
    content: `.hero-floor * { transition: none !important; } ${style}`,
  });
  await page.locator('[data-hero-background="drawn"]').waitFor();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.waitForTimeout(300);
  return page;
}

try {
  for (const [file, width, height, sharp] of [
    ["hero", 1440, 900, 1.5],
    ["hero-phone", 390, 844, 2],
  ] as const) {
    const page = await open(width, height, sharp, DRAWING);
    const picture = await page.locator(".hero-floor").screenshot();
    // Playwright can't write WebP, and Chrome can.
    const webp = await page.evaluate(async (source) => {
      const image = new Image();
      image.src = `data:image/png;base64,${source}`;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      canvas.getContext("2d")!.drawImage(image, 0, 0);
      return canvas.toDataURL("image/webp", 0.8).split(",")[1]!;
    }, picture.toString("base64"));
    await writeFile(`public/landing/${file}.webp`, Buffer.from(webp, "base64"));
    await page.close();
  }
  const page = await open(1200, 630, 1, PREVIEW);
  await page.screenshot({
    path: "public/landing/opengraph-image.jpg",
    type: "jpeg",
    quality: 88,
  });
} finally {
  await browser.close();
  app.close();
}
