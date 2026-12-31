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

// Machines draw the edges of letters a little differently, and WebP is lossy. So
// each CSS pixel only has to match one next to it, in both directions. What is
// left on an unchanged screen is scattered, and a real change is in one place:
// the fullest square of 16 by 16 pixels has at most 7 unchanged, and at least 19
// when a label gets one more letter.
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
  const across = width / 2;
  const down = height / 2;
  const pixels = (picture: string | Buffer) =>
    sharp(picture)
      .removeAlpha()
      .resize(across, down, { fit: "fill" })
      .raw()
      .toBuffer();
  const before = await pixels(path);
  const now = await pixels(shot);
  const near = (from: Buffer, to: Buffer, x: number, y: number) => {
    const at = (y * across + x) * 3;
    for (let row = Math.max(0, y - 1); row <= Math.min(down - 1, y + 1); row++)
      for (
        let column = Math.max(0, x - 1);
        column <= Math.min(across - 1, x + 1);
        column++
      ) {
        const other = (row * across + column) * 3;
        if (
          [0, 1, 2].every((c) => Math.abs(from[at + c]! - to[other + c]!) <= 80)
        )
          return true;
      }
    return false;
  };
  const diff = Buffer.alloc(across * down);
  // The differing pixels above and to the left of each corner, to count squares.
  const total = new Uint32Array((across + 1) * (down + 1));
  const upTo = (x: number, y: number) => total[y * (across + 1) + x]!;
  let most = 0;
  for (let y = 0; y < down; y++)
    for (let x = 0; x < across; x++) {
      const differs = !near(before, now, x, y) || !near(now, before, x, y);
      if (differs) diff[y * across + x] = 255;
      total[(y + 1) * (across + 1) + x + 1] =
        Number(differs) + upTo(x, y + 1) + upTo(x + 1, y) - upTo(x, y);
      const left = Math.max(0, x - 15);
      const top = Math.max(0, y - 15);
      most = Math.max(
        most,
        upTo(x + 1, y + 1) -
          upTo(left, y + 1) -
          upTo(x + 1, top) +
          upTo(left, top),
      );
    }
  console.log(`${name}: ${most} pixels differ in one place`);
  if (most <= 12) return true;
  if (!save) return false;
  await writeFile(out + ".png", shot);
  await sharp(diff, { raw: { width: across, height: down, channels: 1 } })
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
    // Otherwise Linux rounds the width of each letter, and lines wrap elsewhere.
    args: ["--font-render-hinting=none"],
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
          el.lastChild!.textContent = "Connect Github";
        });
        await capture("choose-repository", first, true);
        await button.evaluate((el) => {
          el.lastChild!.textContent = "Connect GitHub";
          el.style.transform = "translateX(2px)";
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
        height: Math.floor(dialog.height - 2),
      });
      await page.goto(app.origin);
      await page
        .getByText("Editing an order applies its discount twice", {
          exact: true,
        })
        .first()
        .click();
      await page.locator(".finding-code").first().waitFor();
      await capture("finding", { x: 554.5, y: 48, width: 693, height: 726 });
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
      await page.getByRole("button", { name: "Manage Slack" }).click();
      await page
        .getByText(/New bugs post to/)
        .first()
        .waitFor();
      await capture("connections", { x: 328, y: 50, width: 800, height: 574 });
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
