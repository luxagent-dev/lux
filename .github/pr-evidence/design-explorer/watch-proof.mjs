import { spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { createHash } from "node:crypto";
import { chromium } from "playwright";
const directory = "test-results/design-explorer";
const path = "web/style.css",
  original = await readFile(path);
const initial = JSON.parse(
  await readFile("public/design-thumbnails/manifest.json", "utf8"),
);
const digest = (revision) =>
  readFile(
    `public/design-thumbnails/${revision}/agents-desktop-light.png`,
  ).then((bytes) => createHash("sha256").update(bytes).digest("hex"));
const before = await digest(initial.revision);
const log = createWriteStream(`${directory}/watch.log`);
const child = spawn(
  process.execPath,
  [
    "scripts/build-web.mjs",
    "--watch",
    "--hostname",
    "127.0.0.1",
    "--port",
    "3198",
  ],
  { stdio: ["ignore", "pipe", "pipe"] },
);
child.stdout.pipe(log);
child.stderr.pipe(log);
const wait = async (predicate) => {
  const end = Date.now() + 180000;
  while (Date.now() < end) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("Development did not publish its update.");
};
let restored = false,
  browser;
try {
  await wait(async () => {
    try {
      return (
        (await fetch("http://127.0.0.1:3198/design")).ok &&
        (await readFile(`${directory}/watch.log`, "utf8")).includes(
          "are current",
        )
      );
    } catch {
      return false;
    }
  });
  browser = await chromium.launch();
  const page = await browser.newPage();
  await page.goto("http://127.0.0.1:3198/design");
  await page.locator("[data-thumbnail=agents] img").waitFor();
  const live = await browser.newPage();
  await live.goto(
    "http://127.0.0.1:3198/design/preview?screen=agents&mode=light",
  );
  await live.locator("[data-design-ready=true]").waitFor();
  await writeFile(
    path,
    Buffer.concat([
      original,
      Buffer.from("\n.agent-list { opacity: 0.75; }\n"),
    ]),
  );
  await live.waitForFunction(
    () =>
      getComputedStyle(document.querySelector(".agent-list")).opacity ===
      "0.75",
  );
  let updated;
  await wait(async () => {
    updated = JSON.parse(
      await readFile("public/design-thumbnails/manifest.json", "utf8"),
    );
    return updated.revision !== initial.revision;
  });
  const after = await digest(updated.revision);
  if (before === after)
    throw new Error("The thumbnail did not change with the UI.");
  await page.waitForFunction(
    (revision) =>
      document
        .querySelector("[data-thumbnail=agents] img")
        ?.src.includes(revision),
    updated.revision,
  );
  await writeFile(path, original);
  restored = true;
  await live.waitForFunction(
    () =>
      getComputedStyle(document.querySelector(".agent-list")).opacity === "1",
  );
  await wait(
    async () =>
      JSON.parse(
        await readFile("public/design-thumbnails/manifest.json", "utf8"),
      ).revision === initial.revision,
  );
  await page.waitForFunction(
    (revision) =>
      document
        .querySelector("[data-thumbnail=agents] img")
        ?.src.includes(revision),
    initial.revision,
  );
  await writeFile(
    `${directory}/watch-receipt.json`,
    JSON.stringify(
      {
        command: `node ${directory}/watch-proof.mjs`,
        input:
          "Temporarily set .agent-list opacity to 0.75 in web/style.css, then restore its original bytes.",
        expected:
          "The live frontend and gallery thumbnails update without a reload.",
        actual: "passed",
        before: initial.revision,
        changed: updated.revision,
        livePreviewChanged: true,
        thumbnailChanged: before !== after,
        galleryRefreshed: true,
        restored: true,
      },
      null,
      2,
    ),
  );
  console.log(
    "Live frontend updates, automatic thumbnail generation, gallery refresh, and restoration passed.",
  );
} finally {
  if (!restored) await writeFile(path, original);
  await browser?.close();
  child.kill("SIGTERM");
  await new Promise((resolve) => child.once("close", resolve));
}
