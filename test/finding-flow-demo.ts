// Synthetic findings and Linear responses; production browser components,
// finding API, SQL filtering, destination persistence and issue linking.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { chromium, type Page } from "playwright";
import { findingFeatureFixture } from "./finding-feature-fixture.ts";
import { installLinearFixture } from "./linear-fixture.ts";
import { checkPage } from "./ui-audit.ts";
import {
  reviewBoxlessControlContrast,
  reviewUnmeasuredContrast,
} from "./ui-contrast.ts";
import policy from "../ui-policy.json" with { type: "json" };

const app = await findingFeatureFixture();
const linear = await installLinearFixture(app);
const output = "artifacts/finding-flow";
await mkdir(output, { recursive: true });
const now = new Date();
const daysAgo = (days: number) =>
  new Date(now.getTime() - days * 86400000).toISOString();
const samples = [
  {
    ...app.findings[0]!,
    createdAt: daysAgo(1),
    severity: "high",
    expected: "Customers can place an order with a valid discount.",
    actual: "Applying WELCOME10 disables the Place order button.",
    steps: "Open checkout, apply WELCOME10, then place the order.",
    suggestedFix: "Recalculate the order total after applying a discount.",
  },
  {
    ...app.findings[1]!,
    createdAt: daysAgo(3),
    severity: "medium",
    status: "suspected",
  },
  {
    ...app.findings[0]!,
    id: randomUUID(),
    title: "Customers can see another account's invoices",
    createdAt: daysAgo(0),
    severity: "critical",
    surface: "https://fieldwork.example/invoices",
    expected: "Customers can only read their own invoices.",
    actual: "Changing the invoice ID returns another account's invoice.",
    steps:
      "Sign in, open an invoice, then replace its ID with an invoice owned by another account.",
    impact: "Private billing details are exposed to other customers.",
    suggestedFix: "Check invoice ownership on every invoice request.",
    fingerprint: "demo-invoice",
  },
  {
    ...app.findings[0]!,
    id: randomUUID(),
    title: "Password reset links remain valid after use",
    createdAt: daysAgo(12),
    severity: "high",
    surface: "https://fieldwork.example/reset-password",
    fingerprint: "demo-reset",
  },
  {
    ...app.findings[1]!,
    id: randomUUID(),
    title: "CSV export omits the selected date range",
    createdAt: daysAgo(36),
    severity: "low",
    surface: "https://fieldwork.example/exports",
    fingerprint: "demo-export",
  },
];
for (const item of samples)
  await app.pool.query(
    `INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'finding',$2,$3) ON CONFLICT(owner,kind,id) DO UPDATE SET data=EXCLUDED.data`,
    [app.owner, item.id, item],
  );
const close = async () => {
  linear.restore();
  await app.close();
};
if (process.argv.includes("--serve")) {
  const handler = app.server.listeners("request")[0]!;
  app.server.removeAllListeners("request");
  const media = new Set([
    "index.html",
    "date-filters-and-sorting.mp4",
    "linear-create-and-link.mp4",
    "1280-light-sorted.png",
    "390-light-sorted.png",
    "1280-light-linear-setup.png",
    "390-dark-linear-one-click.png",
  ]);
  app.server.on("request", async (request, response) => {
    const path = new URL(request.url || "/", app.origin).pathname;
    if (!path.startsWith("/demo"))
      return (handler as (req: typeof request, res: typeof response) => void)(
        request,
        response,
      );
    const file =
      path === "/demo" || path === "/demo/"
        ? "index.html"
        : path.slice("/demo/".length);
    if (!media.has(file)) {
      response.writeHead(404);
      response.end();
      return;
    }
    try {
      const bytes = await readFile(`${output}/${file}`);
      response.writeHead(200, {
        "Content-Type": file.endsWith(".html")
          ? "text/html; charset=utf-8"
          : file.endsWith(".mp4")
            ? "video/mp4"
            : "image/png",
        "Content-Length": bytes.length,
        "Cache-Control": "no-store",
      });
      response.end(bytes);
    } catch {
      response.writeHead(404);
      response.end();
    }
  });
  console.log(`Local preview: ${app.origin}/#findings`);
  await writeFile(
    `${output}/preview.json`,
    JSON.stringify(
      {
        url: app.origin + "/#findings",
        mock: "Synthetic findings and Linear workspace; no real issue creation or model calls.",
      },
      null,
      2,
    ),
  );
  process.once("SIGINT", () => void close().then(() => process.exit()));
  process.once("SIGTERM", () => void close().then(() => process.exit()));
  await new Promise(() => {});
} else {
  const browser = await chromium.launch();
  const audits: any[] = [];
  const errors: string[] = [];
  const audit = async (page: Page, name: string) => {
    const report = await checkPage(page, policy);
    await writeFile(
      `${output}/${name}-lintapple.json`,
      JSON.stringify(report, null, 2),
    );
    const controls = await reviewBoxlessControlContrast(page, report.findings);
    const controlSelectors = new Set(controls.map((item) => item.selector));
    const proof = [
      ...controls,
      ...(await reviewUnmeasuredContrast(
        page,
        report.findings.filter((item) => !controlSelectors.has(item.selector)),
      )),
    ];
    await writeFile(
      `${output}/${name}-contrast.json`,
      JSON.stringify(proof, null, 2),
    );
    const measured = new Set(proof.map((item) => item.selector));
    assert.deepEqual(
      report.findings.filter((item) => !measured.has(item.selector)),
      [],
      name,
    );
    const overlaps = await page
      .locator(".finding-inbox-toolbar")
      .evaluateAll((toolbars) =>
        toolbars.flatMap((toolbar) => {
          const controls = [...toolbar.children]
            .map((element) => ({
              name: element.textContent?.trim(),
              box: element.getBoundingClientRect(),
            }))
            .filter(({ box }) => box.width && box.height);
          return controls.flatMap((a, i) =>
            controls
              .slice(i + 1)
              .filter(
                (b) =>
                  Math.min(a.box.right, b.box.right) -
                    Math.max(a.box.left, b.box.left) >
                    1 &&
                  Math.min(a.box.bottom, b.box.bottom) -
                    Math.max(a.box.top, b.box.top) >
                    1,
              )
              .map((b) => [a.name, b.name]),
          );
        }),
      );
    assert.deepEqual(overlaps, [], "Toolbar controls must not overlap");
    audits.push({
      name,
      findings: report.findings.length,
      supplementalContrast: proof,
    });
    assert.equal(
      await page.evaluate(
        () => document.documentElement.scrollWidth > innerWidth,
      ),
      false,
      "Page overflows horizontally",
    );
  };
  const choose = async (page: Page, label: string, option: string) => {
    await page.getByRole("combobox", { name: label, exact: true }).click();
    await page.getByRole("option", { name: option, exact: true }).click();
  };
  const hold = (page: Page, ms = 1000) => page.waitForTimeout(ms); // Recording pacing only.
  try {
    for (const width of process.argv.includes("--desktop-only")
      ? [1280]
      : [1280, 390])
      for (const colorScheme of process.argv.includes("--desktop-only")
        ? (["light"] as const)
        : (["light", "dark"] as const)) {
        const context = await browser.newContext({
          viewport: { width, height: 900 },
          colorScheme,
          hasTouch: width === 390,
          timezoneId: "America/New_York",
          recordVideo:
            width === 1280 && colorScheme === "light"
              ? { dir: `${output}/raw`, size: { width, height: 900 } }
              : undefined,
        });
        await context.addInitScript((mode) => {
          document.addEventListener("DOMContentLoaded", () => {
            document.documentElement.dataset.mode = mode;
            document.documentElement.style.colorScheme = mode;
          });
        }, colorScheme);
        const page = await context.newPage();
        page.on("pageerror", (error) => errors.push(error.message));
        const suffix = `${width}-${colorScheme}`;
        await page.goto(app.origin + "/#findings");
        await page.locator("[data-inbox-ready]").waitFor();
        await hold(page);
        const filters = page.getByRole("button", { name: /^Filters/ });
        if (width === 390) await filters.tap();
        else await filters.click();
        await choose(page, "Created date", "Last 7 days");
        await audit(page, `${suffix}-date-filter`);
        await page.screenshot({ path: `${output}/${suffix}-date-filter.png` });
        await hold(page);
        await page
          .getByRole("button", { name: "Apply filters", exact: true })
          .click();
        await page.waitForFunction(
          () => document.querySelectorAll(".finding-list-row").length === 3,
        );
        const sortedResponse = page.waitForResponse(
          (response) =>
            response.url().endsWith("/findings/search") &&
            response.request().method() === "POST" &&
            response.request().postDataJSON()?.sort === "severity" &&
            response.ok(),
        );
        await choose(page, "Sort findings", "Highest severity");
        const sortedData = await (await sortedResponse).json();
        await page.waitForFunction(
          (ids) =>
            [...document.querySelectorAll(".finding-list-row")]
              .map((element) => element.getAttribute("data-finding-id"))
              .join(",") === ids.join(","),
          sortedData.items.map((item: { id: string }) => item.id),
        );
        await page.waitForFunction(
          (id) =>
            document
              .querySelector(".finding-list-row")
              ?.getAttribute("data-finding-id") === id,
          samples[2]!.id,
        );
        assert(await page.locator(".finding-list-row").first().isVisible());
        await audit(page, `${suffix}-sorted`);
        await page.screenshot({ path: `${output}/${suffix}-sorted.png` });
        await hold(page, 1500);
        // Save and reopen the view; relative dates and ordering survive refresh.
        await page
          .getByRole("button", { name: "Save view", exact: true })
          .click();
        await page
          .getByLabel("View name", { exact: true })
          .fill(`Recent findings ${suffix}`);
        await page
          .getByRole("dialog")
          .getByRole("button", { name: "Save view", exact: true })
          .click();
        await page.getByRole("dialog").waitFor({ state: "hidden" });
        await page.reload();
        await page.locator("[data-inbox-ready]").waitFor();
        assert(
          page.url().includes("createdPeriod=last7") &&
            page.url().includes("sort=severity"),
        );
        await hold(page);
        if (width === 1280 && colorScheme === "light") {
          const video = page.video()!;
          await page.close();
          await context.close();
          await video.saveAs(`${output}/date-filters-and-sorting.webm`);
        } else {
          await page.close();
          await context.close();
        }
        // Each viewport gets an unlinked finding and no destination initially.
        await app.pool.query("DELETE FROM lux_linear_links WHERE owner=$1", [
          app.owner,
        ]);
        await app.pool.query(
          "DELETE FROM lux_linear_creations WHERE owner=$1",
          [app.owner],
        );
        await app.pool.query(
          "DELETE FROM lux_linear_project_defaults WHERE owner=$1",
          [app.owner],
        );
        linear.created.splice(0);
        const linearContext = await browser.newContext({
          viewport: { width, height: 900 },
          colorScheme,
          hasTouch: width === 390,
          recordVideo:
            width === 1280 && colorScheme === "light"
              ? { dir: `${output}/raw`, size: { width, height: 900 } }
              : undefined,
        });
        await linearContext.addInitScript((mode) => {
          document.addEventListener("DOMContentLoaded", () => {
            document.documentElement.dataset.mode = mode;
            document.documentElement.style.colorScheme = mode;
          });
        }, colorScheme);
        const ticket = await linearContext.newPage();
        ticket.on("pageerror", (error) => errors.push(error.message));
        await ticket.goto(app.origin + `/#finding/${samples[0]!.id}`);
        const create = ticket.getByRole("button", {
          name: "Create Linear issue",
          exact: true,
        });
        await create.waitFor();
        await hold(ticket);
        if (width === 390) await create.tap();
        else await create.click();
        await ticket
          .getByRole("combobox", { name: "Linear team", exact: true })
          .waitFor();
        await ticket
          .getByRole("button", { name: "Create issue", exact: true })
          .last()
          .waitFor({ state: "visible" });
        await hold(ticket);
        await audit(ticket, `${suffix}-linear-setup`);
        await ticket.screenshot({
          path: `${output}/${suffix}-linear-setup.png`,
        });
        await ticket
          .getByRole("dialog")
          .getByRole("button", { name: "Create issue", exact: true })
          .last()
          .click();
        await ticket
          .getByRole("link", { name: "Open ENG-124", exact: true })
          .waitFor();
        await audit(ticket, `${suffix}-linear-linked`);
        await ticket.screenshot({
          path: `${output}/${suffix}-linear-linked.png`,
        });
        await hold(ticket, 1600);
        // With the destination saved, a second finding creates in one click.
        await ticket.goto(app.origin + `/#finding/${samples[1]!.id}`);
        await ticket
          .getByRole("button", { name: "Create Linear issue", exact: true })
          .waitFor();
        await ticket.locator("[data-linear-ready]").waitFor();
        await hold(ticket);
        await ticket
          .getByRole("button", { name: "Create Linear issue", exact: true })
          .click();
        await ticket
          .getByRole("link", { name: "Open ENG-125", exact: true })
          .waitFor();
        assert(
          linear.created[1]!.description.includes("Not independently verified"),
        );
        await ticket.screenshot({
          path: `${output}/${suffix}-linear-one-click.png`,
        });
        await hold(ticket, 1800);
        // Link an existing issue rather than creating another one.
        await ticket.goto(app.origin + `/#finding/${samples[2]!.id}`);
        await ticket
          .getByRole("button", { name: "More Linear actions", exact: true })
          .click();
        await ticket
          .getByRole("menuitem", {
            name: "Link an existing issue",
            exact: true,
          })
          .click();
        await ticket
          .getByRole("button", { name: "Search", exact: true })
          .click();
        const issueChoice = ticket
          .getByRole("listitem")
          .filter({ hasText: linear.existing.identifier })
          .getByRole("button", { name: "Link issue", exact: true });
        await issueChoice.waitFor();
        await audit(ticket, `${suffix}-linear-search`);
        await issueChoice.click();
        await ticket
          .getByRole("link", { name: "Open ENG-81", exact: true })
          .waitFor();
        assert.equal(linear.created.length, 2);
        await hold(ticket, 1400);
        const video = ticket.video();
        await ticket.close();
        await linearContext.close();
        if (video) await video.saveAs(`${output}/linear-create-and-link.webm`);
      }
    assert.deepEqual(errors, []);
    await writeFile(
      `${output}/receipt.json`,
      JSON.stringify(
        {
          passed: true,
          command:
            "node --import ./test/offline-openai.ts test/finding-flow-demo.ts",
          base: "a0b29ab642020eb8f16e53084cf513106c170732",
          mock: "Synthetic findings, authentication and external Linear GraphQL responses. Real Lux React UI, production API handlers and PostgreSQL. No paid runs or real tickets.",
          portraitReason:
            "390px captures verify phone layout and touch controls.",
          audits,
        },
        null,
        2,
      ),
    );
  } finally {
    await browser.close();
    await close();
  }
}
