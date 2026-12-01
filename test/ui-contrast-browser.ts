import { chromium } from "playwright";
import { reviewUnmeasuredContrast } from "./ui-contrast.ts";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
const browser = await chromium.launch();
const proof = [];
await mkdir("test-results/ui-contrast", { recursive: true });
try {
  for (const kind of [
    "scrolled content",
    "low contrast",
    "permanent overlap",
  ]) {
    const page = await browser.newPage({
      viewport: { width: 390, height: 844 },
    });
    await page.setContent(
      `<style>body{margin:0;height:1800px;background:#111;color:${kind === "low contrast" ? "#151515" : "#eee"};font:13px sans-serif}#target{position:absolute;top:610px;left:30px}#cover{position:fixed;bottom:0;left:0;right:0;height:${kind === "permanent overlap" ? "100%" : "250px"};background:#111;z-index:10}</style><span id="target">Projected cost limit</span><div id="cover">Navigation</div>`,
    );
    const check = () =>
      reviewUnmeasuredContrast(page, [
        { rule: "text-contrast", status: "unresolved", selector: "#target" },
      ]);
    if (kind === "scrolled content") {
      const measured = await check();
      assert(measured[0]?.unobstructed);
      proof.push({ kind, passed: true, measured });
    } else {
      await assert.rejects(check(), (error: Error) => {
        const measured = JSON.parse(error.message);
        assert(measured.opaque && measured.normal);
        if (kind === "low contrast")
          assert(measured.unobstructed && measured.ratio < 4.5);
        else assert(!measured.unobstructed && measured.ratio >= 4.5);
        return true;
      });
      proof.push({ kind, correctlyRejected: true });
    }
    assert.equal(await page.evaluate(() => scrollY), 0);
    await page.close();
  }
  await writeFile(
    "test-results/ui-contrast/receipt.json",
    JSON.stringify(proof, null, 2),
  );
  console.log("All three rendered contrast controls passed.");
} finally {
  await browser.close();
}
