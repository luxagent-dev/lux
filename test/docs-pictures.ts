// bun scripts/build-web.mjs && node test/docs-pictures.ts [--write [name ...]]
// Checks the pictures in the docs against the real dashboard. --write retakes
// them all, or only the ones named, and saves the words each one shows.
// The dashboard runs against the same in-memory workspace as the public demo.
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { chromium, type Page } from "playwright";
import sharp from "sharp";
import { createLux } from "./local-server.ts";
import { openSetting } from "./settings-page.ts";

type Crop = { x: number; y: number; width: number; height: number };

// The words and field values a picture shows, one line for each block of text.
// One changed digit is too few pixels to tell from another machine's letters.
const words = (page: Page, crop: Crop) =>
  page.evaluate((crop) => {
    // elementsFromPoint leaves out whatever ignores the pointer.
    const style = document.createElement("style");
    style.textContent = "* { pointer-events: auto !important }";
    document.head.append(style);
    const shown = (element: Element, boxes: Iterable<DOMRect>) =>
      element.checkVisibility({ opacityProperty: true }) &&
      [...boxes].some((box) => {
        const left = Math.max(box.left, crop.x);
        const right = Math.min(box.right, crop.x + crop.width);
        const top = Math.max(box.top, crop.y);
        const bottom = Math.min(box.bottom, crop.y + crop.height);
        if (left >= right || top >= bottom) return false;
        return [0.1, 0.5, 0.9].some((part) => {
          const stack = document.elementsFromPoint(
            left + (right - left) * part,
            (top + bottom) / 2,
          );
          const at = stack.indexOf(element);
          // A menu or window with a solid background covers what is behind it.
          return (
            at >= 0 &&
            stack
              .slice(0, at)
              .every((above) =>
                /^rgba|\//.test(getComputedStyle(above).backgroundColor),
              )
          );
        });
      });
    const lines: string[] = [];
    let last: Element | null = null;
    const nodes = document.createTreeWalker(
      document.body,
      NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT,
    );
    while (nodes.nextNode()) {
      const node = nodes.currentNode;
      if (
        node instanceof HTMLInputElement ||
        node instanceof HTMLTextAreaElement ||
        node instanceof HTMLSelectElement
      ) {
        if (!shown(node, [node.getBoundingClientRect()])) continue;
        lines.push(
          node instanceof HTMLSelectElement
            ? `[${node.selectedOptions[0]?.text ?? ""}]`
            : /^(checkbox|radio)$/.test(node.type)
              ? `[${(node as HTMLInputElement).checked ? "on" : "off"}]`
              : `[${node.value || node.placeholder}]`,
        );
        last = null;
      } else if (node instanceof Text) {
        let block = node.parentElement!;
        // An element with display: contents has no box of its own to find.
        while (getComputedStyle(block).display === "contents")
          block = block.parentElement!;
        const range = document.createRange();
        range.selectNodeContents(node);
        if (!shown(block, range.getClientRects())) continue;
        while (/^(inline|contents)$/.test(getComputedStyle(block).display))
          block = block.parentElement!;
        if (block === last) lines.push(lines.pop() + node.data);
        else if (node.data.trim()) lines.push(node.data);
        else continue;
        last = block;
      }
    }
    style.remove();
    return lines.map((line) => line.replace(/\s+/g, " ").trim()).join("\n");
  }, crop);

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
const taken = new Set<string>();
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
        db.github.installations = []; db.github.rules=[];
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
      async function capture(name: string, crop: Crop, mutation = false) {
        const { x, y, width, height } = crop;
        taken.add(name);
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
        const saved = "docs/public/pictures/" + name + ".txt";
        const text = (await words(page, crop)) + "\n";
        if (write) {
          if (names.length && !names.includes(name)) return;
          await sharp(shot)
            .webp({ quality: 92 })
            .toFile("docs/public/pictures/" + file + ".webp");
          await writeFile(saved, text);
          return;
        }
        if ((await compare(file, shot, !mutation)) === mutation)
          failed.push(file + (mutation ? " missed a change" : " differs"));
        if (mutation) return;
        const before = await readFile(saved, "utf8");
        if (text === before) return;
        failed.push(file + " has other words");
        console.log(`${file} showed:\n${before}\nIt now shows:\n${text}`);
      }
      const first = { x: 184, y: 56, width: 1088, height: 284 };
      await capture("choose-repository", first);
      if (!write) {
        const button = page.locator("#connect-github");
        await button.evaluate((el) => {
          el.lastChild!.textContent = "Connect Github";
        });
        await capture("choose-repository", first, true);
        await button.evaluate((el) => {
          el.lastChild!.textContent = "Choose repositories on GitHub";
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
      const form = {
        x: dialog.x + 1,
        y: dialog.y + 1,
        width: dialog.width - 2,
        height: Math.floor(dialog.height - 2),
      };
      await capture("new-investigation", form);
      if (!write)
        for (const [label, changed] of [
          ["cost", "5.00"],
          ["cost", "2.00"],
          ["minutes", "150"],
          ["minutes", "220"],
        ] as const) {
          const field = page.locator("#investigation-" + label);
          const value = await field.inputValue();
          const before = await words(page, form);
          await field.fill(changed);
          const after = await words(page, form);
          console.log(`${label} ${value} to ${changed}: ${after !== before}`);
          if (after === before) failed.push(`${label} ${changed} missed`);
          await field.fill(value);
        }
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
        y: 475,
        width: 540,
        height: 518,
      });
      await page.keyboard.press("Escape");
      await openSetting(page, "Connections");
      await page.getByRole("button", { name: "Manage Slack" }).click();
      await page
        .getByText(/New bugs post to/)
        .first()
        .waitFor();
      await capture("connections", { x: 328, y: 50, width: 800, height: 574 });
      await page.goto(
        app.origin + "/?empty#workspace/connections?detail=deployments",
      );
      const panel = page.locator(".deployment-settings .connect-room");
      await panel.waitFor();
      await panel.evaluate((element) =>
        element.scrollIntoView({ block: "center" }),
      );
      const box = await panel.boundingBox();
      assert(box);
      await capture("github-access", {
        x: Math.round(box.x),
        y: Math.round(box.y) - 52,
        width: Math.round(box.width),
        height: Math.round(box.height) + 56,
      });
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
assert.deepEqual(
  names.filter((name) => !taken.has(name)),
  [],
  "There are no pictures with these names. The others are " +
    [...taken].join(", "),
);
