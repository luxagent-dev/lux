// Failures this catches: a builder that throws on realistic data, a component
// type the inventory can't draw, output that changes between identical builds,
// screens that overflow at phone width, and UI policy findings. For the brand:
// colors in brand/brand.json that drift from web/style.css, logo files that
// no longer match their recipe, and logos that don't load on the page.
// Repeat: node test/integration-screens-browser.ts
// Evidence: test-results/integration-screens/ (screenshots, Lintapple reports,
// receipt.json with the page hash and per-size results).
import { saveElementPicture } from "./element-picture.ts";
import { checkElementPictures } from "./element-picture-checks.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { chromium } from "playwright";
import { buildBrandAssets, readBrand } from "../scripts/brand-assets.ts";
import { writeInventory } from "../scripts/integration-screens.ts";
import { checkPage } from "./ui-audit.ts";

const brand = readBrand();
const appStyle = await readFile("web/style.css", "utf8");
for (const role of brand.colors.roles)
  assert.ok(
    appStyle.includes(
      `${role.token}: light-dark(${role.light}, ${role.dark});`,
    ),
    `brand/brand.json ${role.name} must match ${role.token} in web/style.css`,
  );
const { stale } = await buildBrandAssets({ check: true });
assert.deepEqual(
  stale,
  [],
  "Brand files must match brand/brand.json. Run node scripts/brand-assets.ts.",
);

const output = resolve("test-results/integration-screens");
await rm(output, { recursive: true, force: true });
const first = writeInventory(join(output, "page"));
const firstHtml = await readFile(first.page, "utf8");
const second = writeInventory(join(output, "page-repeat"));
assert.equal(
  await readFile(second.page, "utf8"),
  firstHtml,
  "Two builds from the same code must produce the same page.",
);
const total = first.inventory.screens.length;
const flows = [
  ...new Set(
    first.inventory.screens.map(
      (screen) => `${screen.integration}-${screen.flow}`,
    ),
  ),
].map((flow) => flow.toLowerCase().replace(/[^a-z0-9]+/g, "-"));

const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const sizes = [
  { name: "desktop", width: 1440, height: 960 },
  { name: "mobile", width: 390, height: 844 },
] as const;
const results: Record<string, unknown>[] = [];
const browser = await chromium.launch();
try {
  await checkElementPictures(browser, output);
  for (const size of sizes)
    for (const colorScheme of ["light", "dark"] as const) {
      const name = `${size.name}-${colorScheme}`;
      const page = await browser.newPage({
        viewport: { width: size.width, height: size.height },
        colorScheme,
        reducedMotion: "reduce",
      });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`file://${first.page}`);
      await page
        .locator("[data-screen]")
        .nth(total - 1)
        .waitFor();

      assert.equal(await page.locator("[data-screen]").count(), total, name);
      assert.deepEqual(
        await page
          .locator("[data-unsupported]")
          .evaluateAll((items) => items.map((item) => item.textContent)),
        [],
        `${name}: every component has a drawing`,
      );
      const layout = await page.evaluate(() => ({
        pageOverflow:
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth,
        empty: [
          ...document.querySelectorAll<HTMLElement>("[data-screen] .frame"),
        ]
          .filter((frame) => frame.getBoundingClientRect().height < 40)
          .map((frame) => frame.closest("[data-screen]")!.id),
        clipped: [
          ...document.querySelectorAll<HTMLElement>("[data-screen] .frame"),
        ]
          .filter((frame) => frame.scrollWidth > frame.clientWidth + 1)
          .map((frame) => frame.closest("[data-screen]")!.id),
      }));
      assert.deepEqual(
        layout,
        { pageOverflow: 0, empty: [], clipped: [] },
        `${name}: screens fit and have content`,
      );

      // Every logo file loads, and message avatars use the brand avatar.
      const logos = await page
        .locator("[data-brand-file] img")
        .evaluateAll((images) =>
          (images as HTMLImageElement[]).map((image) => image.naturalWidth),
        );
      assert.ok(
        logos.length >= brand.logo.files.length && logos.every(Boolean),
        `${name}: brand logos load`,
      );
      assert.match(
        await page
          .locator(".avatar")
          .first()
          .evaluate((avatar) => getComputedStyle(avatar).backgroundImage),
        /^url\("data:image\/png/,
        `${name}: avatar uses the brand file`,
      );

      // The nav reaches each flow, and a menu opens to show its options.
      await page.getByRole("link", { name: "Agent settings" }).click();
      assert.equal(new URL(page.url()).hash, "#discord-agent-settings");
      const menu = page
        .locator("#discord-agent-settings-settings-sections .dc-select")
        .first();
      await menu.locator("summary").click();
      await page
        .locator("#discord-agent-settings-settings-sections .dc-option", {
          hasText: "Run limits",
        })
        .waitFor();

      const report = await checkPage(page, policy);
      await mkdir(join(output, name), { recursive: true });
      await writeFile(
        join(output, name, "lintapple.json"),
        JSON.stringify(report, null, 2) + "\n",
      );
      assert.deepEqual(report.findings, [], `${name}: Lintapple findings`);
      await menu.locator("summary").click();

      await page.evaluate(() => scrollTo(0, 0));
      await page.screenshot({ path: join(output, name, "overview.png") });
      console.log(`Saving ${name} brand`);
      await saveElementPicture(
        page.locator("[data-brand]"),
        join(output, name, "brand.png"),
      );
      if (name === "desktop-dark") {
        let baseline = "";
        for (const limit of [60, 5, 4, 6, 3, 7, 2, 8, 9, 1, 10]) {
          const pair: boolean[] = [];
          for (const method of ["old", "new"]) {
            const sample = await browser.newPage({
              viewport: { width: size.width, height: size.height },
              colorScheme,
              reducedMotion: "reduce",
            });
            await sample.goto(`file://${first.page}`);
            const target = sample.locator('[data-flow="discord-start-a-run"]');
            await target.waitFor();
            await sample.evaluate(async () => {
              await document.fonts.ready;
            });
            await saveElementPicture(
              sample.locator('[data-flow="discord-home"]'),
              join(output, name, `home-${method}-${limit}.png`),
            );
            const cdp = await sample.context().newCDPSession(sample);
            console.log("START", method, limit);
            const guard = setTimeout(() => {
              console.error("Probe stalled", method, limit);
              process.exit(1);
            }, 35000);
            const path = join(output, name, `discord-${method}-${limit}.png`);
            const start = performance.now();
            const picture = (
              method === "old"
                ? target.screenshot({ path })
                : saveElementPicture(target, path)
            ).then(
              () => true,
              (e: Error) => {
                console.log("ERROR", method, limit, String(e), String(e.cause));
                return false;
              },
            );
            await sample.evaluate(
              (limit) =>
                new Promise<void>((resolve) => {
                  const w = window as Window & { count?: number };
                  let n = 0;
                  const tick = () => {
                    w.count = ++n;
                    if (n === limit) resolve();
                    requestAnimationFrame(tick);
                  };
                  requestAnimationFrame(tick);
                }),
              limit,
            );
            await cdp.send("Emulation.setVirtualTimePolicy", {
              policy: "pause",
            });
            console.log("PAUSED", method, limit);
            const ok = await picture;
            const elapsed = performance.now() - start;
            const bounds = await target.evaluate((el) => ({
              box: el.getBoundingClientRect().toJSON(),
              frames: (window as Window & { count?: number }).count,
              scrollY,
            }));
            console.log(
              "BUDGET",
              method,
              limit,
              ok,
              elapsed,
              JSON.stringify(bounds),
            );
            pair.push(ok);
            if (ok) {
              const png = await readFile(path);
              const digest = createHash("sha256").update(png).digest("hex");
              console.log(
                "SAVED",
                method,
                limit,
                png.readUInt32BE(16),
                png.readUInt32BE(20),
                digest,
              );
              if (method === "new") {
                if (limit === 60) baseline = digest;
                if (!pair[0]) {
                  console.log(
                    "PROOF",
                    JSON.stringify(bounds),
                    png.readUInt32BE(16),
                    png.readUInt32BE(20),
                  );
                  console.log("DIGEST", digest);
                  const data = png.toString("base64");
                  for (let i = 0; i < data.length; i += 3000)
                    console.log("PICDATA", data.slice(i, i + 3000));
                  assert.equal(digest, baseline);
                }
              }
            }
            await cdp.send("Emulation.setVirtualTimePolicy", {
              policy: "advance",
            });
            await cdp.detach();
            await sample.close();
            clearTimeout(guard);
          }
          if (limit === 60) assert.deepEqual(pair, [true, true]);
          if (!pair[0] && pair[1]) break;
        }
      }
      for (const flow of flows) {
        console.log(`Saving ${name} flow ${flow}`);
        await saveElementPicture(
          page.locator(`[data-flow="${flow}"]`),
          join(output, name, `${flow}.png`),
        );
      }
      assert.deepEqual(errors, [], `${name}: page errors`);
      results.push({
        ...size,
        name,
        colorScheme,
        screens: total,
        lintapple: 0,
      });
      await page.close();
    }
} finally {
  await browser.close();
}

await writeFile(
  join(output, "receipt.json"),
  JSON.stringify(
    {
      command: "node test/integration-screens-browser.ts",
      expected:
        "Every screen renders with no unsupported components, fits at each size, passes Lintapple, and builds identically twice.",
      screens: total,
      flows,
      pageSha256: createHash("sha256").update(firstHtml).digest("hex"),
      results,
    },
    null,
    2,
  ) + "\n",
);
console.log(`Checked ${total} integration screens. Evidence: ${output}`);
