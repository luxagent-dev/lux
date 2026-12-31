// bun scripts/build-web.mjs && node test/docs-pictures.ts [--write [name ...]]
// Checks the pictures in the docs against the real dashboard. --write retakes
// them all, or only the ones named.
// The dashboard runs against the same in-memory workspace as the public demo.
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright";
import sharp from "sharp";
import { createLux } from "./local-server.ts";
import { openSetting } from "./settings-page.ts";

type Crop = { x: number; y: number; width: number; height: number };

// Compares squares of 2 by 2 CSS pixels, because text edges differ between
// machines and WebP is lossy. Up to 50 squares may differ. A changed label or
// a button moved by 8 pixels must still fail, which the run proves each time.
async function compare(name: string, shot: Buffer, save: boolean) {
  const path = "docs/public/pictures/" + name + ".webp";
  const { width, height } = await sharp(shot).metadata();
  const published = await sharp(path).metadata();
  const out = "test-results/docs-pictures/" + name;
  await mkdir("test-results/docs-pictures", { recursive: true });
  if (published.width !== width || published.height !== height) {
    console.log(
      `${name}: ${published.width}x${published.height} published, ${width}x${height} now`,
    );
    if (save) await writeFile(out + ".png", shot);
    return false;
  }
  const thumb = (img: ReturnType<typeof sharp>) =>
    img
      .removeAlpha()
      .resize(Math.ceil(width / 4), Math.ceil(height / 4), { fit: "fill" })
      .raw()
      .toBuffer();
  const a = await thumb(sharp(path));
  const b = await thumb(sharp(shot));
  let changed = 0;
  for (let i = 0; i < a.length; i += 3) {
    let delta = 0;
    for (let c = i; c < i + 3; c++)
      delta = Math.max(delta, Math.abs(a[c]! - b[c]!));
    if (delta > 32) changed++;
    b.fill(delta, i, i + 3);
  }
  console.log(`${name}: ${changed} squares differ`);
  if (changed <= 50) return true;
  if (!save) return false;
  await writeFile(out + ".png", shot);
  await sharp(b, {
    raw: {
      width: Math.ceil(width / 4),
      height: Math.ceil(height / 4),
      channels: 3,
    },
  })
    .png()
    .toFile(out + "-diff.png");
  return false;
}

const failed: string[] = [];
const [flag, ...names] = process.argv.slice(2);
const write = flag === "--write";
assert(write || !flag, "Use --write, or no argument.");
const { outputFiles } = await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `
      import { installDemo } from "./app/demo/demo-intercept.ts";
      installDemo(() => {}, { configure(db) {
        if (!location.search) return;
        for (const key of ["agents","runs","findings","evidence","events","coverage","reviews","notifications","projects"])
          db[key] = [];
        db.github.installations = [];
      } });
    `,
  },
  bundle: true,
  write: false,
});

const directory = await mkdtemp(join(tmpdir(), "lux-pictures-"));
const app = await createLux({ directory, port: 0, worker: false });
try {
  const browser = await chromium.launch({
    channel: process.platform === "darwin" ? "chrome" : undefined,
  });
  try {
    for (const colorScheme of ["light", "dark"] as const) {
      const page = await browser.newPage({
        viewport: { width: 1280, height: 1000 },
        deviceScaleFactor: 2,
        colorScheme,
        reducedMotion: "reduce",
        timezoneId: "UTC",
        locale: "en-US",
        // The demo workspace runs in the page and compiles its input checks.
        bypassCSP: true,
      });
      await page.clock.setFixedTime(new Date("2026-12-28T20:40:00Z"));
      await page.addInitScript({ content: outputFiles[0]!.text });
      await page.goto(app.origin + "/?empty");
      await page.locator("#connect-github:enabled").waitFor();
      async function capture(
        name: string,
        { x, y, width, height }: Crop,
        mutation = false,
      ) {
        await page.mouse.move(0, 0);
        await page.evaluate(async () => {
          await document.fonts.ready;
        });
        const shot = await sharp(
          await page.screenshot({ animations: "disabled", caret: "hide" }),
        )
          .extract({
            left: Math.round(2 * x),
            top: Math.round(2 * y),
            width: width * 2,
            height: height * 2,
          })
          .png()
          .toBuffer();
        const file = name + "-" + colorScheme;
        if (write) {
          if (!names.length || names.includes(name))
            await sharp(shot)
              .webp({ quality: 92 })
              .toFile("docs/public/pictures/" + file + ".webp");
        } else if ((await compare(file, shot, !mutation)) === mutation)
          failed.push(file + (mutation ? " missed a change" : " differs"));
      }
      const first = { x: 184, y: 56, width: 648, height: 319 };
      await capture("choose-repository", first);
      if (!write) {
        const button = page.locator("#connect-github");
        await button.evaluate((el) => {
          el.lastChild!.textContent = "Link GitHub";
        });
        await capture("choose-repository", first, true);
        await button.evaluate((el) => {
          el.lastChild!.textContent = "Connect GitHub";
          el.style.transform = "translateX(8px)";
        });
        await capture("choose-repository", first, true);
      }
      await page
        .locator("#first-repository")
        .fill("https://github.com/acme/storefront");
      await page.locator("#first-repository-continue").click();
      await page.locator("#investigation-branch").waitFor();
      const dialog = await page.getByRole("dialog").boundingBox();
      assert(dialog);
      await capture("new-investigation", {
        x: dialog.x + 1,
        y: dialog.y + 1,
        width: dialog.width - 2,
        height: dialog.height - 2,
      });
      await page.goto(app.origin);
      await page
        .getByText("Editing an order applies its discount twice", {
          exact: true,
        })
        .first()
        .click();
      await page.locator(".finding-code").first().waitFor();
      await capture("finding", { x: 554.5, y: 43, width: 693, height: 469 });
      await page
        .getByRole("button", { name: "More actions", exact: true })
        .click();
      await page.locator(".finding-menu").waitFor();
      await capture("finding-actions", {
        x: 529.5,
        y: 465,
        width: 540,
        height: 528,
      });
      await page.keyboard.press("Escape");
      await openSetting(page, "Connections");
      await page
        .getByText(/New bugs post to/)
        .first()
        .waitFor();
      await capture("connections", { x: 256, y: 190, width: 768, height: 390 });
      await page.close();
    }
  } finally {
    await browser.close();
  }
} finally {
  await app.close();
  await rm(directory, { recursive: true, force: true });
}

assert.deepEqual(failed, []);
