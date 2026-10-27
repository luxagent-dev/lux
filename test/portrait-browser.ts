import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { chromium } from "playwright";
import { portraitPreview } from "./portrait-fixture.ts";
const directory = await mkdtemp(join(tmpdir(), "lux-portrait-"));
const output = "artifacts/reviews/portrait";
await mkdir(output, { recursive: true });
for (const phase of ["before", "after"])
  execFileSync("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=0x28485a:s=390x844:d=8",
    "-pix_fmt",
    "yuv420p",
    "-y",
    join(directory, phase + ".mp4"),
  ]);
const app = await portraitPreview(directory, directory);
const lintBin = execFileSync(
  "npm",
  ["exec", "--yes", "--package=lintapple@0.1.17", "--", "which", "lintapple"],
  { encoding: "utf8" },
).trim();
const { checkPage } = await import(
  resolve(dirname(realpathSync(lintBin)), "../src/index.js")
);
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
const reports: unknown[] = [];
const findings: unknown[] = [];
try {
  browser = await chromium.launch(
    process.platform === "darwin" ? { channel: "chrome" } : {},
  );
  for (const width of [320, 390, 1440])
    for (const colorScheme of ["light", "dark"] as const) {
      const context = await browser.newContext({
        viewport: { width, height: width < 800 ? 844 : 1000 },
        colorScheme,
      });
      const page = await context.newPage();
      const audit = async (name: string) => {
        await page.mouse.move(0, 0);
        await page.waitForTimeout(250);
        const report = await checkPage(page, policy);
        reports.push({ width, colorScheme, name, ...report });
        await writeFile(
          output + "/report.json",
          JSON.stringify(reports, null, 2),
        );
        await page.screenshot({
          path: `${output}/${width}-${colorScheme}-${name}.png`,
          fullPage: true,
        });
        if (report.findings.length)
          findings.push({
            width,
            colorScheme,
            name,
            findings: report.findings,
          });
      };
      await page.goto(app.origin + "/#reviews");
      await page.locator('[data-recording-ready="true"]').waitFor();
      if (width > 760)
        assert.equal(
          await page.evaluate(() => window.scrollY),
          0,
          "Opening the bottom queue must not scroll the review page",
        );
      assert.equal(
        await page
          .getByRole("button", { name: "Description", exact: true })
          .getAttribute("aria-expanded"),
        "true",
      );
      assert.equal(
        await page
          .getByRole("tab", { name: "Both", exact: true })
          .getAttribute("aria-selected"),
        "true",
      );
      const description = page.locator(".description-panel");
      const content = description.locator(".description-content");
      await content
        .getByRole("heading", { name: "Steps to reproduce" })
        .waitFor();
      assert.equal(await content.locator("strong").innerText(), "Space");
      assert.equal(
        (await content.locator("pre code").innerText()).trim(),
        '{"file": "Project plan.md"}',
      );
      assert.equal(await content.locator("ul > li").count(), 2);
      assert.equal(await content.locator("ol > li").count(), 5);
      assert.equal(await content.locator("script, img").count(), 0);
      assert.equal(
        await content
          .getByRole("link", { name: "Unsafe link", exact: true })
          .count(),
        0,
      );
      assert.equal(await content.locator('a[href^="javascript:"]').count(), 0);
      assert.equal(
        await content
          .getByRole("link", { name: "pull request", exact: true })
          .getAttribute("href"),
        "https://github.com/gholtzap/hexmix/pull/87",
      );
      const heading = description.locator(".sheet-heading");
      const headingBefore = (await heading.boundingBox())!;
      const videoBefore = (await page.locator(".recordings").boundingBox())!;
      const panelBox = (await description.boundingBox())!;
      assert(videoBefore.height >= 100, "Keep part of the recording visible");
      if (width < 800) {
        assert(panelBox.height <= 844 * 0.4, "Limit the mobile sheet height");
        assert(
          Math.min(videoBefore.y + videoBefore.height, 844) -
            Math.max(0, videoBefore.y) >=
            100,
          "Keep the recording visible in the phone viewport",
        );
      } else {
        assert(
          videoBefore.x > panelBox.x + panelBox.width,
          "Keep the recording beside the description",
        );
      }
      await audit("description-top");
      await content.hover();
      await page.mouse.wheel(0, 10000);
      await page.waitForFunction(() => {
        const content = document.querySelector(".description-content")!;
        return content.scrollTop > 0;
      });
      assert.deepEqual(await heading.boundingBox(), headingBefore);
      assert.deepEqual(
        await page.locator(".recordings").boundingBox(),
        videoBefore,
      );
      await content
        .getByRole("heading", { name: "End of description" })
        .waitFor();
      await audit("description-bottom");
      await page
        .getByRole("button", { name: "Close description", exact: true })
        .click();
      assert.equal(await description.count(), 0);
      assert(
        await page
          .getByRole("button", { name: "Description", exact: true })
          .evaluate((el) => el === document.activeElement),
      );
      await page
        .getByRole("button", { name: "Jump to change", exact: true })
        .click();
      await page.getByRole("menuitem", { name: /Select Favorites/ }).click();
      await page.getByRole("tab", { name: "After", exact: true }).click();
      await page
        .getByRole("button", { name: "Play video", exact: true })
        .click();
      for (const view of ["Before", "Both", "After"]) {
        await page.getByRole("tab", { name: view, exact: true }).click();
        await page.waitForFunction(
          (view) => {
            const videos = [
              ...document.querySelectorAll<HTMLVideoElement>(
                ".recordings video",
              ),
            ];
            return videos.every(
              (video, index) =>
                video.paused ===
                !(view === "Both" || index === (view === "Before" ? 0 : 1)),
            );
          },
          view,
          { timeout: 1500 },
        );
        if (view === "Both") {
          await page
            .getByRole("button", { name: "Sync timelines", exact: true })
            .click();
          await page
            .getByRole("button", { name: "Sync timelines", exact: true })
            .click();
          await page.waitForFunction(() =>
            [
              ...document.querySelectorAll<HTMLVideoElement>(
                ".recordings video",
              ),
            ].every((video) => !video.paused),
          );
        }
        const position = await page
          .locator(".recordings video")
          .nth(view === "After" ? 1 : 0)
          .evaluate((video) => (video as HTMLVideoElement).currentTime);
        assert(
          position >= 3.6 && position < 6,
          "Keep the playback position while switching views",
        );
      }
      await page
        .getByRole("button", { name: "Pause video", exact: true })
        .click();
      const pausedPosition = await page
        .locator(".recordings video")
        .last()
        .evaluate((video) => (video as HTMLVideoElement).currentTime);
      await page.getByRole("tab", { name: "Before", exact: true }).click();
      assert(
        await page
          .locator(".recordings video")
          .evaluateAll((videos) =>
            videos.every((video) => (video as HTMLVideoElement).paused),
          ),
      );
      assert(
        Math.abs(
          (await page
            .locator(".recordings video")
            .first()
            .evaluate((video) => (video as HTMLVideoElement).currentTime)) -
            pausedPosition,
        ) < 0.1,
      );
      await audit("playback-view-switches");
      await page.getByRole("tab", { name: "After", exact: true }).click();
      if (width === 320) {
        await context.close();
        continue;
      }
      await audit("change-area");
      await page.getByRole("tab", { name: "Both", exact: true }).click();
      await audit("both");
      const windows = page.locator(".video-window");
      await windows.first().click();
      await page.waitForFunction(() =>
        [
          ...document.querySelectorAll<HTMLVideoElement>(".recordings video"),
        ].every((video) => !video.paused),
      );
      await windows.last().click();
      await page.waitForFunction(() =>
        [
          ...document.querySelectorAll<HTMLVideoElement>(".recordings video"),
        ].every((video) => video.paused),
      );
      await windows.first().press("Space");
      await page
        .getByRole("button", { name: "Pause both videos", exact: true })
        .waitFor();
      await windows.first().press("Enter");
      await page
        .getByRole("button", { name: "Recording view", exact: true })
        .click();
      await audit("view-controls");
      await page.getByRole("button", { name: "Zoom in", exact: true }).click();
      assert.equal(
        await page.locator(".comparison-player").getAttribute("data-zoom"),
        "1.5",
      );
      await page.keyboard.press("Escape");
      await page
        .getByRole("dialog", { name: "Recording view", exact: true })
        .waitFor({ state: "hidden" });
      const initialPositions = await page
        .locator(".recordings video")
        .evaluateAll((videos) => videos.map((video) => video.style.left));
      const bounds = (await windows.first().boundingBox())!;
      await page.mouse.move(
        bounds.x + bounds.width / 2,
        bounds.y + bounds.height / 2,
      );
      await page.mouse.down();
      await page.mouse.move(
        bounds.x + bounds.width / 2 + 30,
        bounds.y + bounds.height / 2,
        { steps: 4 },
      );
      await page.mouse.up();
      assert.notDeepEqual(
        await page
          .locator(".recordings video")
          .evaluateAll((videos) => videos.map((video) => video.style.left)),
        initialPositions,
      );
      assert(
        await page
          .locator(".recordings video")
          .evaluateAll((videos) =>
            videos.every((video) => (video as HTMLVideoElement).paused),
          ),
      );
      await windows.first().focus();
      await page.keyboard.press("ArrowRight");
      const positions = await page
        .locator(".recordings video")
        .evaluateAll((v) => v.map((x) => x.style.left));
      assert.equal(positions[0], positions[1]);
      await audit("linked-zoom");
      await page
        .getByRole("button", { name: "Jump to change", exact: true })
        .click();
      await audit("moments");
      await page.getByRole("menuitem", { name: /Open Trash/ }).click();
      for (const time of await page
        .locator(".recordings video")
        .evaluateAll((v) => v.map((x) => (x as HTMLVideoElement).currentTime)))
        assert(Math.abs(time - 6.4) < 0.1);
      await page.getByRole("tab", { name: "Before", exact: true }).click();
      await page.getByRole("tab", { name: "After", exact: true }).click();
      assert(
        Math.abs(
          (await page
            .locator(".recordings video")
            .last()
            .evaluate((v) => (v as HTMLVideoElement).currentTime)) - 6.4,
        ) < 0.1,
      );
      await page
        .getByRole("button", { name: "Recording view", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Show full recording", exact: true })
        .click();
      assert.equal(
        await page.locator(".comparison-player").getAttribute("data-zoom"),
        "1",
      );
      await page.keyboard.press("Escape");
      await audit("full-recording");
      await page
        .getByRole("button", { name: "Fullscreen", exact: true })
        .click();
      await page.waitForFunction(
        () =>
          !!document.fullscreenElement ||
          document
            .querySelector(".comparison-player")
            ?.getAttribute("data-expanded") === "true",
      );
      await page
        .getByRole("button", { name: "Exit fullscreen", exact: true })
        .blur();
      await audit("fullscreen");
      await page
        .getByRole("button", { name: "Playback settings", exact: true })
        .click();
      await page
        .getByRole("dialog", { name: "Playback settings", exact: true })
        .waitFor();
      await page
        .getByRole("button", { name: "Close Playback settings", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Exit fullscreen", exact: true })
        .click();
      await context.close();
    }
  assert.deepEqual(findings, [], JSON.stringify(findings));
  console.log(`Passed ${reports.length} comparison UI states.`);
} finally {
  await browser?.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
