import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { portraitPreview } from "./portrait-fixture.ts";
import { checkPage } from "./ui-audit.ts";
const directory = await mkdtemp(join(tmpdir(), "lux-review-responsive-"));
const output = "test-results/review-responsive";
await mkdir(output, { recursive: true });
execFileSync("ffmpeg", [
  "-hide_banner",
  "-loglevel",
  "error",
  "-f",
  "lavfi",
  "-i",
  "color=c=0x28485a:s=1280x900",
  "-frames:v",
  "1",
  "-y",
  join(directory, "example.png"),
]);
const app = await portraitPreview(directory, directory);
const browser = await chromium.launch();
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const reports: unknown[] = [];
try {
  for (const width of [320, 390, 1440])
    for (const colorScheme of ["light", "dark"] as const) {
      const page = await browser.newPage({
        viewport: { width, height: 844 },
        colorScheme,
        reducedMotion: "reduce",
      });
      await page.route("**/api/reviews/search", async (route) => {
        const result = await (await route.fetch()).json();
        result.bugs = [
          {
            ...result.bugs[0],
            id: "85",
            title:
              "Ignore commented CSS values when choosing a primary color from a pasted theme",
            evidence: {
              ...result.bugs[0].evidence,
              kind: "image",
              before: app.origin + "/portrait/example.png",
              after: app.origin + "/portrait/example.png",
            },
          },
        ];
        await route.fulfill({ json: result });
      });
      await page.goto(app.origin + "/reviews/gholtzap/hexmix/pull/85");
      await page.locator(".image-surface img").first().waitFor();
      await page.waitForFunction(() =>
        [
          ...document.querySelectorAll<HTMLImageElement>(".image-surface img"),
        ].every((image) => image.complete && image.naturalWidth),
      );
      if (width < 800) {
        const title = page.locator(".review-title .truncated-text-label");
        assert(
          await title.evaluate(
            (element) => element.scrollWidth <= element.clientWidth + 1,
          ),
          "The full review title must be readable on a phone.",
        );
        const panels = page.locator(".recording-panel");
        const before = (await panels.nth(0).boundingBox())!;
        const after = (await panels.nth(1).boundingBox())!;
        assert(
          before.width >= width - 80,
          "Each comparison needs the phone's full working width.",
        );
        assert(
          after.y >= before.y + before.height,
          "Both comparisons stack on a phone.",
        );
        const nav = page.getByRole("navigation", { name: "Mobile navigation" });
        const reviews = nav.getByRole("button", {
          name: "Reviews",
          exact: true,
        });
        assert.equal(await reviews.getAttribute("aria-current"), "page");
        for (const button of await nav.getByRole("button").all()) {
          const bounds = (await button.boundingBox())!;
          assert(
            bounds.width >= 44 && bounds.height >= 44,
            "Every navigation tab supports touch.",
          );
        }
        await page
          .getByRole("button", { name: "Merge to main", exact: true })
          .scrollIntoViewIfNeeded();
        const action = (await page
          .getByRole("button", { name: "Merge to main", exact: true })
          .boundingBox())!;
        const navigation = (await nav.boundingBox())!;
        assert(
          action.y + action.height <= navigation.y,
          "Navigation must not cover the final action at the bottom of the page.",
        );
      } else {
        assert.equal(
          await page.locator("#reviews-nav").getAttribute("data-active"),
          "true",
        );
      }
      const report = await checkPage(page, policy);
      reports.push({ width, colorScheme, ...report });
      assert.deepEqual(report.findings, []);
      await page.screenshot({
        path: `${output}/${width}-${colorScheme}.png`,
        fullPage: true,
      });
      await page.close();
    }
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        command:
          "node --import ./test/offline-openai.ts test/review-responsive-browser.ts",
        synthetic: true,
        passed: true,
        reports,
      },
      null,
      2,
    ),
  );
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
