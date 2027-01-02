// Failures this guards against: the finding page starting on an empty list or
// on records the finding does not cite; search and filters that do not narrow
// the list, or a count that disagrees with it; a record that opens without
// its saved contents; "Show more" repeating or dropping records; the logs page
// losing the finding it came from; a copied record link that does not open
// that record; rows wider than a phone; and controls that break the UI policy.
import { releaseCases } from "../scripts/test-cases.mjs";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { chromium } from "playwright";
import { findingFeatureFixture } from "./finding-feature-fixture.ts";
import { runLogPage } from "../src/run-logs.ts";
import { checkPage } from "./ui-audit.ts";
import { innerSpace } from "./inner-space.ts";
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
  for (const [width, theme] of releaseCases([1440, 390], [
    "dark",
    "light",
  ] as const)) {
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
    const cited = section.locator("a.finding-log-row");
    await cited.first().waitFor();
    assert.equal(await cited.count(), 1);
    await audit("finding-evidence");
    // It opens in the full log with its saved contents.
    await cited.first().click();
    await page
      .getByRole("button", { name: "Technical details", exact: true })
      .waitFor();
    await page.getByText("HTTP 422", { exact: false }).first().waitFor();
    await page.goBack();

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
    assert.equal(await page.locator(".run-log[data-linked]").count(), 1);
    await box(/^Linked to this finding \(1\)/).click();
    await settled(`${TOTAL} records`);
    // Without the filter it shows the whole run, a page at a time.
    assert.equal(await rows.count(), 50);
    await page.getByRole("button", { name: "Show more", exact: true }).click();
    await page.waitForFunction(
      (total) => document.querySelectorAll(".run-log-row").length === total,
      TOTAL,
    );
    assert.equal(
      await page.getByRole("button", { name: "Show more" }).count(),
      0,
    );
    assert.equal(
      new Set(
        await rows.evaluateAll((items) =>
          items.map((item) => item.getAttribute("aria-controls")),
        ),
      ).size,
      TOTAL,
    );
    // Search narrows the list and the count together.
    const search = page.getByRole("searchbox", { name: "Search records" });
    await search.fill("ITEM-3");
    await settled(`10 of ${TOTAL} records`);
    assert.equal(await rows.count(), 10);
    await search.fill("nothing-like-this");
    await page.getByText("No records match.", { exact: true }).waitFor();
    await page
      .getByRole("button", { name: "Clear filters", exact: true })
      .last()
      .click();
    await settled(`${TOTAL} records`);
    await box(/^5xx \(1\)/).click();
    await settled(`1 of ${TOTAL} records`);
    assert.equal(
      (await rows.first().innerText()).includes("/api/item-3"),
      true,
    );
    // Eight network records failed, and so did the one the finding cites.
    // Network then narrows the list, so wait for each answer in turn.
    await box(/^4xx/).click();
    await settled(`9 of ${TOTAL} records`);
    await box(/^Network/).click();
    await settled(`8 of ${TOTAL} records`);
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
    await page.getByRole("button", { name: "Copy link", exact: true }).click();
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
    // The run itself includes all records. Each request tick opens its own
    // row, and only the fields saved with that record can be inspected.
    await page.goto(`${app.origin}/#run/${finding.runId}`);
    await page.getByRole("tab", { name: "Logs", exact: true }).press("Enter");
    await settled(`${TOTAL} records`);
    const requests = page.locator(".run-logs-tab");
    const ticks = requests.locator(".request-ticks [role=button]");
    await ticks.first().press("Enter");
    await requests
      .getByText("Saved address was rejected.", { exact: true })
      .first()
      .waitFor();
    assert.equal(
      await requests.getByRole("tab", { name: "Headers" }).count(),
      0,
    );
    await requests.getByRole("tab", { name: "Request", exact: true }).click();
    assert.match(
      await requests.locator(".request-body pre").innerText(),
      /POST fieldwork.example\/checkout/,
    );
    await requests
      .getByRole("button", { name: "Filter by type or finding" })
      .click();
    const more = page.getByRole("dialog", {
      name: "Filter by type or finding",
    });
    await more.getByText("Linked to a finding").waitFor();
    assert((await innerSpace(more)) >= 12, "The filters touch the edge");
    await page.keyboard.press("Escape");
    await more.waitFor({ state: "detached" });
    await requests.getByRole("button", { name: "Errors only" }).click();
    await settled(`9 of ${TOTAL} records`);
    assert.equal(await ticks.count(), 9);
    for (const [label, option] of [
      ["Method", "GET"],
      ["Status", "5xx"],
      ["Domain", "cdn.example.net"],
    ] as const) {
      await requests.getByRole("combobox", { name: label }).click();
      await page.getByRole("option", { name: option, exact: true }).click();
    }
    await settled(`1 of ${TOTAL} records`);
    assert.match(
      await requests.locator("button.run-log-row").innerText(),
      /item-3/,
    );
    // The local store has no retention job. Simulate the hosted revision
    // change and the empty page returned after the retention period.
    const runPath = `**/api/runs/${finding.runId}`;
    const returned = () =>
      page.evaluate(() =>
        document.dispatchEvent(new Event("visibilitychange")),
      );
    await requests.locator("button.run-log-row").click();
    await requests.getByText("Technical details", { exact: true }).waitFor();
    await page.route(runPath + "/revision", (route) =>
      route.fulfill({ json: { revision: "expired", state: "completed" } }),
    );
    await page.route(
      (url) => url.pathname === `/api/runs/${finding.runId}`,
      async (route) => {
        const response = await route.fetch();
        await route.fulfill({
          response,
          json: {
            ...(await response.json()),
            evidence: [],
            evidenceExpired: true,
          },
        });
      },
    );
    await returned();
    await page.getByText("Evidence expired.", { exact: true }).waitFor();
    assert.equal(
      await page.locator(".run-log-detail, .run-log-row").count(),
      0,
    );
    await page.goBack();
    await page
      .getByRole("button", { name: "Technical details", exact: true })
      .waitFor();
    assert.equal(page.url(), link);
    await page.route(runPath + "/logs?*", (route) =>
      route.fulfill({ json: runLogPage([], [], {}) }),
    );
    await returned();
    await settled("0 records");
    assert.equal(
      await page.locator(".run-log-detail, .run-log-row").count(),
      0,
    );
    assert.equal(page.url(), link);
    assert.deepEqual(errors, []);
    checks.push(
      `${width}px ${theme}: finding page lists cited records, record contents, paging, search, full logs page filters, record link, UI policy.`,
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
