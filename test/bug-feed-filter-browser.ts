// Failure cases: old-site results after an error, missing site labels on retry,
// late responses replacing a newer filter, stale page/status results, and lost
// pagination or empty-result recovery. All requests use an offline fixture.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { seedRunState } from "./run-fixture.ts";
import {
  agentSchema,
  projectSchema,
  type Project,
  type Run,
  type Evidence,
} from "../src/domain.ts";
import { checkPage } from "./ui-audit.ts";
import { reviewBoxlessControlContrast } from "./ui-contrast.ts";

const directory = await mkdtemp(join(tmpdir(), "lux-feed-filter-"));
const output = "test-results/bug-feed-filter";
await mkdir(output, { recursive: true });
await rm(join(output, "receipt.json"), { force: true });
const app = await createLux({ directory, worker: false, port: 0 });
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const reports: unknown[] = [],
  checks: unknown[] = [];
try {
  const fixtures: { project: Project; run: Run; evidence: Evidence }[] = [];
  const start = Date.now() - 3600000;
  for (const origin of [
    "https://www.northstar.example.test",
    "https://partners-enterprise-warehouse-operations.example.test",
    "http://northstar.example.test",
    "https://api.northstar.example.test",
    "https://docs.northstar.example.test",
    "https://northstar.example.test:8443",
  ]) {
    const project = app.store.insert(
      "project",
      projectSchema.parse({ name: new URL(origin).hostname, origin }),
    );
    const agent = app.store.insert(
      "agent",
      agentSchema.parse({ projectId: project.id, mode: "first" }),
    );
    const run = await app.runner.startRun(agent.id);
    await seedRunState(app.store, run.id, "completed");
    app.store.db
      .prepare(
        "UPDATE records SET data=json_set(data,'$.createdAt',?) WHERE id=?",
      )
      .run(new Date(start).toISOString(), run.id);
    const evidence = app.store.insert("evidence", {
      runId: run.id,
      phase: "explore",
      kind: "http",
      contextId: run.id,
      action: { method: "POST", url: origin + "/addresses" },
      observation: { status: 500, body: "The address was not saved." },
    });
    fixtures.push({ project, run, evidence });
  }
  for (let i = 0; i < 28; i++) {
    const { project, run, evidence } =
      fixtures[i >= 25 && i < 27 ? 1 : i % 2 ? 2 : 0]!;
    const finding = app.store.insert("finding", {
      projectId: project.id,
      runId: run.id,
      title: `Address ${String(i).padStart(2, "0")} disappears after saving`,
      impact: "Customers must enter their delivery address again.",
      suggestedFix: "Persist the address before completing the save.",
      severity: "medium",
      surface: project.origin + "/addresses",
      expected: "The address persists.",
      actual: "The address disappears after reload.",
      steps: "Save the address and reload.",
      basis: "The form offers to save the address.",
      evidenceIds: [evidence.id],
      status: "confirmed",
      fingerprint: `filter-${i}`,
      ...(i === 27 ? { queueState: "invalid" } : {}),
    });
    app.store.db
      .prepare(
        "UPDATE records SET data=json_set(data,'$.createdAt',?) WHERE id=?",
      )
      .run(new Date(start + (i + 1) * 60000).toISOString(), finding.id);
  }
  for (const width of [1440])
    for (const colorScheme of ["dark"] as const) {
      const page = await browser.newPage({
        viewport: { width, height: width <= 390 ? 844 : 900 },
        colorScheme,
        hasTouch: width <= 390,
        deviceScaleFactor: 2,
        reducedMotion: "reduce",
      });
      page.setDefaultTimeout(10000);
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const releases: (() => void)[] = [];
      let next:
        | "fail"
        | { started: () => void; released: Promise<void> }
        | undefined;
      function holdNext() {
        let started!: () => void, release!: () => void;
        const ready = new Promise<void>((resolve) => {
          started = resolve;
        });
        const released = new Promise<void>((resolve) => {
          release = resolve;
        });
        releases.push(release);
        next = { started, released };
        return { ready, release };
      }
      await page.route("**/api/findings/search", async (route) => {
        const action = next;
        next = undefined;
        if (action === "fail")
          return route.fulfill({
            status: 503,
            json: { error: "Could not load findings." },
          });
        if (action) {
          const response = await route.fetch();
          action.started();
          await action.released;
          await route.fulfill({ response });
        } else await route.continue();
      });
      const audit = async (state: string) => {
        await page.mouse.move(0, 0);
        const report = await checkPage(page, policy);
        const contrastProof = await reviewBoxlessControlContrast(
          page,
          report.findings,
        );
        reports.push({ width, colorScheme, state, ...report, contrastProof });
        await writeFile(`${output}/ui.json`, JSON.stringify(reports, null, 2));
        const proved = new Set(contrastProof.map((proof) => proof.selector));
        assert.deepEqual(
          report.findings.filter((finding) => !proved.has(finding.selector)),
          [],
        );
      };
      const count = async (amount: number) =>
        page.waitForFunction(
          (n) => document.querySelectorAll(".bug-feed-item").length === n,
          amount,
        );
      const select = async (site: string) => {
        const picker = page.getByRole("combobox", { name: "Filter by site" });
        const option = page.getByRole("option", { name: site, exact: true });
        if (width <= 390) {
          await picker.tap();
          await option.tap();
        } else {
          await picker.click();
          await option.click();
        }
      };
      try {
        await page.goto(app.origin + "/#feed");
        await count(20);
        const picker = page.getByRole("combobox", { name: "Filter by site" });
        // The site filter is a field like the search beside it.
        const fill = (field: typeof picker) =>
          field.evaluate((node) => getComputedStyle(node).backgroundColor);
        assert.equal(
          await fill(picker),
          await fill(page.getByRole("searchbox").first()),
        );
        if (width <= 390) await picker.tap();
        else {
          await picker.focus();
          await page.keyboard.press("Enter");
        }
        await page
          .getByRole("option", { name: "All sites", exact: true })
          .waitFor();
        await page.screenshot({
          path: `${output}/${width}-${colorScheme}-sites.png`,
        });
        const siteLabels = await page.getByRole("option").allTextContents();
        assert.equal(
          siteLabels.filter(
            (label) => label.trim() === "northstar.example.test",
          ).length,
          1,
        );
        assert(!siteLabels.some((label) => label.trim().startsWith("www.")));
        for (const name of [
          "api.northstar.example.test",
          "docs.northstar.example.test",
          "northstar.example.test:8443",
        ])
          assert(siteLabels.some((label) => label.trim() === name));
        // Keep the open-popup report separate: contrast behind the popup cannot
        // be measured. The closed and selected states use the strict audit below.
        const menuReport = await checkPage(page, policy);
        await writeFile(
          `${output}/${width}-${colorScheme}-menu-ui.json`,
          JSON.stringify(menuReport, null, 2),
        );
        await page.keyboard.press("Escape");
        next = "fail";
        await select("northstar.example.test");
        await page.locator('.bug-feed > [role="alert"]').waitFor();
        await page.waitForTimeout(1800);
        await page.screenshot({
          path: `${output}/${width}-${colorScheme}-error.png`,
        });
        assert.equal(
          await page.locator(".bug-feed-item").count(),
          0,
          "A failed filter must not show the previous site's results.",
        );
        assert.equal(
          await page.locator('.bug-feed [aria-label="Fix feed pages"]').count(),
          0,
        );
        assert.equal(
          (
            await page
              .getByRole("combobox", { name: "Filter by site" })
              .innerText()
          ).trim(),
          "northstar.example.test",
        );
        await audit("failed-site-filter");
        await page.getByRole("button", { name: "Retry", exact: true }).click();
        await count(20);
        assert(
          (await page.locator(".fix-page-url").allTextContents()).every((url) =>
            /^(www\.)?northstar\./.test(url),
          ),
        );
        await audit("retry-recovered");
        const search = page.getByRole("searchbox", { name: "Search fixes" });
        const held = holdNext();
        const oldResponse = page.waitForResponse(
          (response) =>
            response.url().endsWith("/api/findings/search") &&
            response.request().postDataJSON().search === "address" &&
            response.request().postDataJSON().site === "northstar.example.test",
        );
        await search.fill("address");
        await held.ready;
        assert.equal(
          await page.locator(".bug-feed-item").count(),
          0,
          "Changed filters must hide mismatched results while pending.",
        );
        assert(
          await page.getByText("Loading fixes…", { exact: true }).isVisible(),
        );
        await audit("pending-filter");
        await select("partners-enterprise-warehouse-operations.example.test");
        await count(2);
        const site = page.getByRole("combobox", { name: "Filter by site" });
        const siteBox = (await site.boundingBox())!;
        const searchBox = (await page
          .locator(".fix-feed-filters .search-field")
          .boundingBox())!;
        assert(siteBox.x + siteBox.width + 7 <= searchBox.x);
        assert.equal(await search.inputValue(), "address");
        assert.equal(
          await page.evaluate(
            () => document.documentElement.scrollWidth > innerWidth,
          ),
          false,
        );
        assert.equal(
          await site
            .locator(":scope > span")
            .first()
            .evaluate((el) => getComputedStyle(el).textOverflow),
          "ellipsis",
        );
        await site.click();
        const fullSite = page.getByRole("option", {
          name: "partners-enterprise-warehouse-operations.example.test",
          exact: true,
        });
        assert.equal(
          (await fullSite.innerText()).trim(),
          "partners-enterprise-warehouse-operations.example.test",
        );
        await page.screenshot({
          path: `${output}/${width}-${colorScheme}-long-site-menu.png`,
        });
        await page.keyboard.press("Escape");
        assert.equal(await search.inputValue(), "address");
        held.release();
        await oldResponse;
        await page.waitForTimeout(300);
        assert.equal(await page.locator(".bug-feed-item").count(), 2);
        assert(
          (await page.locator(".fix-page-url").allTextContents()).every((url) =>
            url.startsWith("partners-enterprise-warehouse-operations."),
          ),
        );
        await audit("late-response-ignored");
        await select("northstar.example.test");
        await count(20);
        next = "fail";
        await page.getByRole("button", { name: "Next", exact: true }).click();
        await page.locator('.bug-feed > [role="alert"]').waitFor();
        assert.equal(await page.locator(".bug-feed-item").count(), 0);
        await page.getByRole("button", { name: "Retry", exact: true }).click();
        await count(5);
        await page.getByText("2 of 2", { exact: true }).waitFor();
        await audit("page-two-retry");
        next = "fail";
        await page
          .getByRole("button", { name: "Reviewed", exact: true })
          .click();
        await page.locator('.bug-feed > [role="alert"]').waitFor();
        assert.equal(await page.locator(".bug-feed-item").count(), 0);
        await page.getByRole("button", { name: "Retry", exact: true }).click();
        await count(1);
        assert.equal(
          await page
            .getByRole("button", { name: "Reviewed", exact: true })
            .getAttribute("aria-pressed"),
          "true",
        );
        await audit("reviewed-retry");
        await search.fill("no matching report");
        await page
          .getByText("No fixes match these filters.", { exact: true })
          .waitFor();
        assert.equal(await page.locator(".bug-feed-item").count(), 0);
        await audit("empty-search");
        assert.deepEqual(errors, []);
        checks.push({
          width,
          colorScheme,
          passed: true,
          scenarios: [
            "normalized-site-menu",
            "www-and-apex-results-across-pages",
            "failed-site-filter",
            "retry",
            "pending-filter",
            "late-response",
            "long-site-label-and-menu",
            "page-two-retry",
            "reviewed-retry",
            "empty-search",
          ],
        });
      } finally {
        for (const release of releases) release();
        await page.close();
      }
    }
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        passed: true,
        command:
          "node --import ./test/offline-openai.ts test/bug-feed-filter-browser.ts",
        synthetic: true,
        noPaidCalls: true,
        uiCoverage: {
          strict:
            "Closed, loading, error, retry, selected, pagination, reviewed, and empty states.",
          openMenu:
            "Raw menu-ui.json reports retained separately. The base version also reports background-control tooltip, keyboard, state, and unmeasured-contrast findings while the popup is open.",
        },
        checks,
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
