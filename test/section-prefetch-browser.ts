import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";

// Failure cases: section code still waits for the click; the first workspace
// load downloads section code nobody asked for; pointing at a section
// downloads its code twice; a prefetched section does not open.
const directory = await mkdtemp(join(tmpdir(), "lux-section-prefetch-"));
const output = "test-results/section-prefetch";
await mkdir(output, { recursive: true });
process.env.OPENAI_API_KEY = "offline-test-not-real";
const app = await createLux({ directory, worker: false, port: 0 });
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const sections = [
  { label: "Reviews", chunk: "reviews", heading: "Reviews" },
  { label: "Findings", chunk: "finding-inbox", heading: "Findings" },
] as const;
const receipts: Record<string, unknown>[] = [];
try {
  for (const width of [390, 1440])
    for (const intent of ["pointer", "focus"] as const) {
      const page = await browser.newPage({
        viewport: { width, height: 900 },
        colorScheme: "dark",
        reducedMotion: "reduce",
      });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const chunks: string[] = [];
      page.on("request", (request) => {
        const name = new URL(request.url()).pathname.match(
          /\/chunks\/([a-z-]+)-[A-Za-z0-9]+\.js$/,
        )?.[1];
        if (name) chunks.push(name);
      });
      await page.goto(`${app.origin}/#agents`);
      await page.waitForLoadState("networkidle");
      for (const section of sections) {
        const beforeIntent = chunks.filter((c) => c === section.chunk).length;
        const button = page
          .getByRole(width < 768 ? "navigation" : "complementary")
          .getByRole("button", { name: section.label, exact: true })
          .first();
        const requested = page.waitForRequest((request) =>
          new URL(request.url()).pathname.includes(`/chunks/${section.chunk}-`),
        );
        if (intent === "pointer") await button.hover();
        else await button.focus();
        await requested;
        await page.waitForLoadState("networkidle");
        await button.click();
        await page
          .getByRole("heading", { name: section.heading, exact: true })
          .first()
          .waitFor();
        await page.waitForLoadState("networkidle");
        receipts.push({
          width,
          intent,
          section: section.label,
          beforeIntent,
          downloads: chunks.filter((c) => c === section.chunk).length,
        });
      }
      assert.deepEqual(errors, []);
      await page.close();
    }
  await writeFile(`${output}/receipt.json`, JSON.stringify(receipts, null, 2));
  for (const receipt of receipts) {
    assert.equal(receipt.beforeIntent, 0, JSON.stringify(receipt));
    assert.equal(receipt.downloads, 1, JSON.stringify(receipt));
  }
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
