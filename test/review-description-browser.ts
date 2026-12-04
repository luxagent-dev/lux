import { copyMediaFixture } from "./media-fixture.ts";
import { caseValues } from "../scripts/test-cases.mjs";
import { checkPage } from "./ui-audit.ts";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  rm,
  copyFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import type { Review } from "../src/reviews.ts";
import { portraitPreview } from "./portrait-fixture.ts";
const directory = await mkdtemp(join(tmpdir(), "lux-description-"));
const output = "artifacts/reviews/description";
await mkdir(output, { recursive: true });
await copyMediaFixture("description.mp4", join(directory, "before.mp4"));
await copyFile(join(directory, "before.mp4"), join(directory, "after.mp4"));
await copyMediaFixture("description.png", join(directory, "example.png"));
const reviews = [84, 85, 91].map((id) => ({
  id: String(id),
  title: `Review ${id}`,
  sha: String(id).repeat(20),
  url: `https://github.com/gholtzap/hexmix/pull/${id}`,
  draft: false,
  author: "gholtzap",
  evidence: {
    kind: "video",
    commit: String(id).repeat(20),
    before: "/portrait/before.mp4",
    after: "/portrait/after.mp4",
    summary: "Copy the selected colour.",
    steps: [],
    examples: [
      {
        kind: "image",
        src: "/portrait/example.png",
        description: `Description for review ${id}.`,
      },
      ...(id === 84
        ? [
            {
              kind: "video",
              src: "/portrait/after.mp4",
              description: "Copy CSS with the keyboard.",
            },
          ]
        : []),
    ],
  },
})) as Review[];
const app = await portraitPreview(directory, directory, 0, reviews);
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const browser = await chromium.launch();
const reports: unknown[] = [];
try {
  for (const width of caseValues("width", [390, 1440]))
    for (const colorScheme of caseValues("theme", ["light", "dark"] as const)) {
      const page = await browser.newPage({
        viewport: { width, height: 1000 },
        colorScheme,
        reducedMotion: "reduce",
      });
      await page.goto(app.origin + "/reviews/gholtzap/hexmix/pull/84");
      await page.locator('[data-recording-ready="true"]').waitFor();
      // The workspace follows the system color scheme.
      assert.equal(
        await page.locator("html").getAttribute("data-mode"),
        colorScheme,
      );
      const audit = async (state: string) => {
        await page.mouse.move(0, 0);
        await page.waitForFunction(() =>
          document
            .getAnimations()
            .filter((animation) =>
              Number.isFinite(
                Number(animation.effect?.getComputedTiming().iterations),
              ),
            )
            .every((animation) => animation.playState === "finished"),
        );
        const report = await checkPage(page, policy);
        await writeFile(
          `${output}/${width}-${colorScheme}-${state}.json`,
          JSON.stringify(report, null, 2),
        );
        assert.deepEqual(
          report.findings,
          [],
          `${width}-${colorScheme}-${state}`,
        );
        assert(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
        );
        await page.screenshot({
          path: `${output}/${width}-${colorScheme}-${state}.png`,
          fullPage: true,
        });
        reports.push({ width, colorScheme, state, ...report });
      };
      // Phones open reviews on the comparison, with the description closed.
      if (width < 761)
        await page
          .getByRole("button", { name: "Description", exact: true })
          .click();
      await page.locator(".description-panel").waitFor();
      await page.locator(".description-panel").focus();
      await audit("description-open");
      await page
        .getByRole("button", { name: "Close description", exact: true })
        .click();
      await page.getByRole("tab", { name: "Both", exact: true }).click();
      await page.getByRole("heading", { level: 1 }).click();
      await audit("comparison");
      await page.close();
    }
  await writeFile(
    `${output}/report.json`,
    JSON.stringify(
      {
        passed: true,
        synthetic: true,
        paidCalls: 0,
        command: "node test/review-description-browser.ts",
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
