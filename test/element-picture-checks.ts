import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Browser, Page } from "playwright";
import { saveElementPicture } from "./element-picture.ts";

export async function checkElementPictures(browser: Browser, output: string) {
  async function check(name: string, prepare: (page: Page) => Promise<void>) {
    const page = await browser.newPage();
    try {
      await page.setContent(
        '<main><div style="width:300px;height:200px"></div></main>',
      );
      await prepare(page);
      const path = join(output, name + ".png");
      await saveElementPicture(page.locator("div"), path);
      const png = await readFile(path);
      assert.deepEqual(
        [png.readUInt32BE(16), png.readUInt32BE(20)],
        [300, 200],
        name,
      );
    } finally {
      await page.close();
    }
  }

  const results = await Promise.allSettled([
    check("opening", (page) =>
      page.evaluate(() => {
        for (const [selector, transform] of [
          ["main", "scaleX(.5)"],
          ["div", "scaleY(.5)"],
        ] as const) {
          const element = document.querySelector(selector)!;
          element
            .animate([{ transform }, { transform: "none" }], {
              duration: 1000,
              fill: "both",
            })
            .pause();
        }
      }),
    ),
    check("appearing", (page) =>
      page.evaluate(() => {
        const element = document.querySelector("div")!;
        element.hidden = true;
        setTimeout(() => {
          element.hidden = false;
        }, 250);
      }),
    ),
  ]);
  const errors = results.flatMap((r) =>
    r.status === "rejected" ? [r.reason] : [],
  );
  if (errors.length) throw new AggregateError(errors, "Element pictures");
}
