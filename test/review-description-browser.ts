import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { chromium } from "playwright";
import type { Review } from "../src/reviews.ts";
import { portraitPreview } from "./portrait-fixture.ts";
const directory = await mkdtemp(join(tmpdir(), "lux-description-"));
const output = "artifacts/reviews/description";
await mkdir(output, { recursive: true });
for (const phase of ["before", "after"])
  execFileSync("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=0x28485a:s=1100x620:d=3",
    "-pix_fmt",
    "yuv420p",
    "-y",
    join(directory, phase + ".mp4"),
  ]);
execFileSync("ffmpeg", [
  "-hide_banner",
  "-loglevel",
  "error",
  "-f",
  "lavfi",
  "-i",
  "color=c=0x28485a:s=300x180",
  "-frames:v",
  "1",
  "-threads",
  "1",
  join(directory, "example.png"),
]);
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
const lintBin = execFileSync(
  "npm",
  ["exec", "--yes", "--package=lintapple@0.1.17", "--", "which", "lintapple"],
  { encoding: "utf8" },
).trim();
const { checkPage } = await import(
  resolve(dirname(realpathSync(lintBin)), "../src/index.js")
);
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const reports: any[] = [];
try {
  for (const width of [320, 390, 1440])
    for (const colorScheme of ["light", "dark"] as const) {
      const context = await browser.newContext({
        viewport: { width, height: 900 },
        colorScheme,
      });
      const page = await context.newPage();
      const panel = page.locator(".description-panel");
      const toggle = page.getByRole("button", {
        name: "Description",
        exact: true,
      });
      const motion = () =>
        page.waitForFunction(async () => {
          await new Promise((r) =>
            requestAnimationFrame(() => requestAnimationFrame(r)),
          );
          return document
            .getAnimations()
            .filter((a) =>
              Number.isFinite(Number(a.effect?.getComputedTiming().iterations)),
            )
            .every((a) => a.playState === "finished");
        });
      const audit = async (state: string) => {
        await page.mouse.move(0, 0);
        await motion();
        const report = await checkPage(page, policy);
        reports.push({ width, colorScheme, state, ...report });
        await writeFile(
          output + "/report.json",
          JSON.stringify(reports, null, 2),
        );
        await page.screenshot({
          path: `${output}/${width}-${colorScheme}-${state}.png`,
          fullPage: true,
        });
      };
      const select = async (name: string, id: number) => {
        const button = page.getByRole("button", { name, exact: true });
        assert(
          await button.evaluate((el) => !!el.closest("footer.review-actions")),
        );
        await button.click();
        await page.waitForURL("**/pull/" + id);
        await motion();
        assert(
          await page
            .getByRole("button", { name, exact: true })
            .evaluate((el) =>
              (el as HTMLButtonElement).disabled
                ? Boolean(document.activeElement?.closest(".review-title"))
                : el === document.activeElement,
            ),
        );
      };
      let selectedView = "Both";
      const checkPanel = async (state: string, open: boolean) => {
        assert.equal(
          await page
            .getByRole("tab", { name: selectedView, exact: true })
            .getAttribute("aria-selected"),
          "true",
          state,
        );
        assert.equal(await panel.count(), open ? 1 : 0, state);
        assert.equal(
          await toggle.getAttribute("aria-expanded"),
          String(open),
          state,
        );
        if (open) await panel.focus();
        await audit(state);
      };
      await page.goto(app.origin + "/reviews/gholtzap/hexmix/pull/84");
      assert(
        await page
          .getByRole("button", { name: "Previous review", exact: true })
          .isDisabled(),
      );
      await panel.waitFor();
      for (const fullscreen of [false, true]) {
        if (fullscreen)
          await page
            .getByRole("button", { name: "Fullscreen", exact: true })
            .click();
        for (const [key, id] of [
          ["ArrowRight", 85],
          ["ArrowLeft", 84],
        ] as const) {
          await page.locator(".review-title h2").focus();
          await page.keyboard.press(key);
          await page.waitForURL("**/pull/" + id);
          await motion();
          assert(
            await page
              .locator(".review-title h2")
              .evaluate((el) => el === document.activeElement),
          );
          assert.equal(
            await panel.evaluate((el) => el === document.activeElement),
            false,
          );
        }
        await page.getByRole("tab", { name: "Both", exact: true }).focus();
        await audit(fullscreen ? "fullscreen-arrow-focus" : "arrow-focus");
        if (fullscreen)
          await page
            .getByRole("button", { name: "Exit fullscreen", exact: true })
            .click();
      }
      await checkPanel("default-open", true);
      const image = panel.getByRole("button", {
        name: "Expand image: example 1 image",
        exact: true,
      });
      await image.locator("img").waitFor();
      assert.equal(
        await panel.getByText("Expand image", { exact: true }).count(),
        0,
      );
      assert.equal(
        await panel.getByRole("link", { name: /recording/ }).count(),
        0,
      );
      const thumbnail = (await image.boundingBox())!;
      await image.click();
      const dialog = page.getByRole("dialog", {
        name: "Example 1 image",
        exact: true,
      });
      await dialog.waitFor();
      await motion();
      assert(
        (await dialog.locator("img").boundingBox())!.width > thumbnail.width,
      );
      await audit("image-expanded");
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      assert(await image.evaluate((el) => el === document.activeElement));
      await image.click();
      await page
        .getByRole("button", { name: "Close Example 1 image", exact: true })
        .click();
      await page.getByRole("tab", { name: "Both", exact: true }).click();
      await page
        .getByRole("button", { name: "Playback settings", exact: true })
        .click();
      await page
        .getByLabel("Playback speed", { exact: true })
        .selectOption("1.5");
      await page.getByRole("checkbox", { name: "Mute", exact: true }).check();
      await page
        .getByRole("checkbox", { name: "Loop playback", exact: true })
        .check();
      await page
        .getByRole("button", { name: "Close Playback settings", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Play both videos", exact: true })
        .click();
      await page.waitForFunction(
        () => document.querySelector("video")!.currentTime > 0,
      );
      await select("Next review", 85);
      await checkPanel("next-open", true);
      assert((await panel.innerText()).includes("review 85"));
      await page.waitForFunction(() =>
        [
          ...document.querySelectorAll<HTMLVideoElement>(".recordings video"),
        ].every(
          (video) =>
            video.readyState >= 1 &&
            video.playbackRate === 1.5 &&
            video.muted &&
            video.paused &&
            video.currentTime === 0,
        ),
      );
      await page
        .getByRole("button", { name: "Playback settings", exact: true })
        .click();
      assert.equal(
        await page.getByLabel("Playback speed", { exact: true }).inputValue(),
        "1.5",
      );
      assert(
        await page
          .getByRole("checkbox", { name: "Mute", exact: true })
          .isChecked(),
      );
      assert(
        await page
          .getByRole("checkbox", { name: "Loop playback", exact: true })
          .isChecked(),
      );
      await audit("preferences-preserved");
      await page
        .getByRole("button", { name: "Close Playback settings", exact: true })
        .click();
      selectedView = "Before";
      await page.getByRole("tab", { name: selectedView, exact: true }).click();
      await select("Previous review", 84);
      await checkPanel("previous-open", true);
      selectedView = "After";
      await page.getByRole("tab", { name: selectedView, exact: true }).click();
      const queueToggle = page.getByRole("button", {
        name: "Toggle review queue",
        exact: true,
      });
      if ((await queueToggle.getAttribute("aria-expanded")) !== "true")
        await queueToggle.click();
      await page
        .locator(".review-queue-entry")
        .filter({ hasText: "Review 91" })
        .click();
      await page.waitForURL("**/pull/91");
      await checkPanel("queue-open", true);
      await page.goBack();
      await checkPanel("back-open", true);
      await page
        .getByRole("button", { name: "Close description", exact: true })
        .click();
      await select("Next review", 85);
      await checkPanel("next-closed", false);
      await page.goBack();
      await checkPanel("back-closed", false);
      await toggle.click();
      assert(await panel.evaluate((el) => el === document.activeElement));
      await select("Next review", 85);
      await checkPanel("reopened-next", true);
      await panel.focus();
      await page.keyboard.press("Escape");
      await select("Next review", 91);
      await checkPanel("escape-next-closed", false);
      assert(
        await page
          .getByRole("button", { name: "Next review", exact: true })
          .isDisabled(),
      );
      await page.route("**/portrait/example.png", (route) => route.abort());
      await page.reload();
      assert.equal(await toggle.getAttribute("aria-expanded"), "true");
      assert.equal(
        await page
          .getByRole("tab", { name: "Both", exact: true })
          .getAttribute("aria-selected"),
        "true",
      );
      await panel
        .getByRole("link", { name: "Open example image", exact: true })
        .waitFor();
      await audit("image-error");
      await context.close();
    }
  assert.equal(
    reports.flatMap((r) => r.findings).length,
    0,
    JSON.stringify(reports.filter((r) => r.findings.length)),
  );
  console.log(`Passed ${reports.length} description states.`);
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
