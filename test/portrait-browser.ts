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
  for (const width of [390, 1440])
    for (const colorScheme of ["light", "dark"] as const) {
      const context = await browser.newContext({
        viewport: { width, height: 1000 },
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
      await audit("change-area");
      await page.getByRole("tab", { name: "Both", exact: true }).click();
      await audit("both");
      const windows = page.locator(".video-window");
      await windows.first().click();
      await page.waitForFunction(() =>
        [...document.querySelectorAll("video")].every((video) => !video.paused),
      );
      await windows.last().click();
      await page.waitForFunction(() =>
        [...document.querySelectorAll("video")].every((video) => video.paused),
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
        .locator("video")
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
          .locator("video")
          .evaluateAll((videos) => videos.map((video) => video.style.left)),
        initialPositions,
      );
      assert(
        await page
          .locator("video")
          .evaluateAll((videos) =>
            videos.every((video) => (video as HTMLVideoElement).paused),
          ),
      );
      await windows.first().focus();
      await page.keyboard.press("ArrowRight");
      const positions = await page
        .locator("video")
        .evaluateAll((v) => v.map((x) => x.style.left));
      assert.equal(positions[0], positions[1]);
      await audit("linked-zoom");
      await page
        .getByRole("button", { name: "Jump to change", exact: true })
        .click();
      await audit("moments");
      await page.getByRole("menuitem", { name: /Open Trash/ }).click();
      for (const time of await page
        .locator("video")
        .evaluateAll((v) => v.map((x) => (x as HTMLVideoElement).currentTime)))
        assert(Math.abs(time - 6.4) < 0.1);
      await page.getByRole("tab", { name: "Before", exact: true }).click();
      await page.getByRole("tab", { name: "After", exact: true }).click();
      assert(
        Math.abs(
          (await page
            .locator("video")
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
  console.log("Passed 28 portrait comparison UI states.");
} finally {
  await browser?.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
