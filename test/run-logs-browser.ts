// Failures this guards against: the finding page starting on an empty list or
// on records the finding does not cite; search and filters that do not narrow
// the list, or a count that disagrees with it; a record that opens without
// its saved contents; "Show more" repeating or dropping records; the logs page
// losing the finding it came from; a copied record link that does not open
// that record; rows wider than a phone; and controls that break the UI policy.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { chromium } from "playwright";
import { findingFeatureFixture } from "./finding-feature-fixture.ts";
import { checkPage } from "./ui-audit.ts";
import {
  reviewBoxlessControlContrast,
  reviewUnmeasuredContrast,
} from "./ui-contrast.ts";
import policy from "../ui-policy.json" with { type: "json" };

const app = await findingFeatureFixture(),
  browser = await chromium.launch();
const output = "test-results/run-logs-browser";
await mkdir(output, { recursive: true });
const checks: string[] = [];
const finding = app.findings[0]!;
// The fixture run already has one cited HTTP record. Add enough records for a
// second page, with a known few that fail.
const sites = ["fieldwork.example", "cdn.example.net"];
for (let index = 0; index < 64; index++)
  app.localStore.insert("evidence", {
    runId: finding.runId,
    phase: "explore",
    kind: index % 8 === 0 ? "browser" : "browser_network",
    contextId: finding.runId,
    action:
      index % 8 === 0
        ? { action: "click" }
        : { method: index % 5 === 0 ? "POST" : "GET" },
    observation:
      index % 8 === 0
        ? {
            url: "https://fieldwork.example/checkout",
            targetLabel: `Step ${index}`,
          }
        : {
            url: `https://${sites[index % 2]}/api/item-${index}`,
            status: index === 3 ? 500 : index % 10 === 1 ? 404 : 200,
          },
  });
const TOTAL = 65;
try {
  for (const width of [1440, 390])
    for (const theme of ["dark", "light"] as const) {
      const page = await browser.newPage({
        viewport: { width, height: 960 },
        colorScheme: theme,
        reducedMotion: "reduce",
        hasTouch: width === 390,
      });
      await page.addInitScript(
        (mode) =>
          window.addEventListener("DOMContentLoaded", () => {
            document.documentElement.dataset.mode = mode;
            document.documentElement.style.colorScheme = mode;
          }),
        theme,
      );
      await page
        .context()
        .grantPermissions(["clipboard-read", "clipboard-write"]);
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      const audit = async (state: string) => {
        const report = await checkPage(page, policy);
        const controls = await reviewBoxlessControlContrast(
            page,
            report.findings,
          ),
          measured = new Set(controls.map((p) => p.selector));
        const contrastProof = [
          ...controls,
          ...(await reviewUnmeasuredContrast(
            page,
            report.findings.filter((f) => !measured.has(f.selector)),
          )),
        ];
        for (const item of contrastProof) measured.add(item.selector);
        await writeFile(
          `${output}/${width}-${theme}-${state}.json`,
          JSON.stringify({ ...report, contrastProof }, null, 2),
        );
        assert.deepEqual(
          report.findings.filter((f) => !measured.has(f.selector)),
          [],
          `${width} ${theme} ${state}`,
        );
        await page.screenshot({
          path: `${output}/${width}-${theme}-${state}.png`,
          fullPage: true,
        });
      };
      const rows = page.locator(".run-log-row");
      const status = page.locator(".run-logs-count");
      const settled = (text: string) =>
        page
          .locator(".run-logs-count")
          .filter({ hasText: new RegExp(`^${text}$`) })
          .waitFor();

      // The finding page starts on the one record this finding cites.
      await page.goto(`${app.origin}/#finding/${finding.id}`);
      const section = page.getByRole("region", {
        name: "Evidence",
        exact: true,
      });
      await settled(`1 of ${TOTAL} records`);
      assert.equal(await rows.count(), 1);
      assert.equal(
        await section
          .getByRole("button", { name: "Linked only", exact: true })
          .getAttribute("aria-pressed"),
        "true",
      );
      assert.equal(await page.locator(".run-log[data-linked]").count(), 1);
      // Opening a record reads its saved contents.
      await rows.first().click();
      await section
        .getByRole("button", { name: "Technical details", exact: true })
        .waitFor();
      await section.getByText("HTTP 422", { exact: false }).first().waitFor();
      await audit("finding-evidence");
      await rows.first().click();

      // Turning the filter off shows the whole run, a page at a time.
      await section
        .getByRole("button", { name: "Linked only", exact: true })
        .click();
      await settled(`${TOTAL} records`);
      assert.equal(await rows.count(), 50);
      await section
        .getByRole("button", { name: "Show more", exact: true })
        .click();
      await page.waitForFunction(
        (total) => document.querySelectorAll(".run-log-row").length === total,
        TOTAL,
      );
      assert.equal(
        await page.getByRole("button", { name: "Show more" }).count(),
        0,
      );
      assert.equal(await rows.count(), TOTAL);
      assert.equal(
        new Set(
          await page
            .locator(".run-log-row")
            .evaluateAll((items) =>
              items.map((item) => item.getAttribute("aria-controls")),
            ),
        ).size,
        TOTAL,
      );
      // Search narrows the list and the count together.
      await section
        .getByRole("searchbox", { name: "Search records" })
        .fill("ITEM-3");
      await settled(`10 of ${TOTAL} records`);
      assert.equal(await rows.count(), 10);
      await section
        .getByRole("searchbox", { name: "Search records" })
        .fill("nothing-like-this");
      await section.getByText("No records match.", { exact: true }).waitFor();
      await section
        .getByRole("button", { name: "Clear filters", exact: true })
        .click();
      await settled(`${TOTAL} records`);

      // The full page keeps the finding and offers every filter.
      await section
        .getByRole("link", { name: "Open full logs", exact: true })
        .click();
      await page
        .getByRole("heading", { name: "Logs", exact: true, level: 1 })
        .waitFor();
      await settled(`1 of ${TOTAL} records`);
      await page
        .getByRole("link", { name: "Back to finding", exact: true })
        .waitFor();
      if (width === 390) await page.locator(".run-logs-filter-toggle").click();
      const box = (name: RegExp) => page.getByRole("checkbox", { name });
      await box(/^Linked to this finding \(1\)/).click();
      await settled(`${TOTAL} records`);
      await box(/^5xx \(1\)/).click();
      await settled(`1 of ${TOTAL} records`);
      assert.equal(
        (await rows.first().innerText()).includes("/api/item-3"),
        true,
      );
      await box(/^4xx/).click();
      await box(/^Network/).click();
      // The count and the list update together; compare them once both have.
      await page.waitForFunction(() => {
        const shown = Number(
          document
            .querySelector(".run-logs-count")
            ?.textContent?.split(" of ")[0],
        );
        return (
          shown > 1 &&
          document.querySelectorAll(".run-log-row").length === shown
        );
      });
      const failed = Number((await status.innerText()).split(" of ")[0]);
      assert.equal(await rows.count(), failed);
      assert(failed > 1 && failed < TOTAL, String(failed));
      for (const text of await page.locator(".run-log-status").allInnerTexts())
        assert(Number(text) >= 400, text);
      await audit("logs-page");
      assert.equal(
        await page.evaluate(
          () => document.documentElement.scrollWidth > innerWidth,
        ),
        false,
        "rows fit the screen",
      );

      // A copied record link opens the page with that record open.
      await rows.first().click();
      await page
        .getByRole("button", { name: "Copy link", exact: true })
        .click();
      const link = await page.evaluate(() => navigator.clipboard.readText());
      assert.match(link, /#logs\/[a-f0-9-]+\?finding=[a-f0-9-]+&record=/);
      await page.goto("about:blank");
      await page.goto(link);
      await page
        .getByRole("button", { name: "Technical details", exact: true })
        .waitFor();
      assert.equal(
        await page.locator('.run-log-row[aria-expanded="true"]').count(),
        1,
      );
      assert.deepEqual(errors, []);
      checks.push(
        `${width}px ${theme}: finding page starts on cited records, record contents, paging, search, full logs page filters, record link, UI policy.`,
      );
      await page.close();
    }
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        passed: true,
        command: "node test/run-logs-browser.ts",
        source:
          "Browser -> local server and production finding handlers -> PostgreSQL and the local store. Synthetic records; no providers or outbound requests.",
        checks,
      },
      null,
      2,
    ),
  );
} finally {
  await browser.close();
  await app.close();
}
