// Failures: cross-workspace report access, unverified exports, hostile repository
// paths, secrets in target URLs, long reports truncated by URL limits, lost input
// after errors, clipboard denial, unsafe Markdown, and a stale destination.
import { pickInFindingMenu } from "./findings-page.ts";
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
const output = "test-results/finding-github-issue";
await mkdir(output, { recursive: true });
const finding = app.findings[0]!,
  checks: string[] = [];
const request = (method: string, id: string, body?: unknown, token = "read") =>
  fetch(`${app.origin}/api/v1/findings/${id}/github-issue`, {
    method,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
try {
  await app.store.update("project", app.project.id, {
    repairSettings: {
      enabled: false,
      repository: "fieldwork/storefront",
      maxMinutes: 10,
      maxCostCents: 100,
      startScript: "dev",
      checkScripts: ["test"],
      sourcePaths: ["src"],
    },
  });
  assert.equal(
    (await request("GET", finding.id, undefined, "other")).status,
    404,
  );
  assert.equal(
    (
      await request(
        "POST",
        finding.id,
        { repository: "fieldwork/storefront" },
        "other",
      )
    ).status,
    404,
  );
  for (const repository of [
    "https://evil.example/a/b",
    "https://%",
    "https://github.com:444/fieldwork/repo",
    "fieldwork/..",
    "../repo",
    "fieldwork/repo?body=changed",
    "https://user:password@github.com/fieldwork/repo",
    "https://github.com/fieldwork/repo/issues",
  ])
    assert.equal(
      (await request("POST", finding.id, { repository })).status,
      400,
    );
  const report = await (await request("GET", finding.id)).json();
  assert.equal(report.repository, "fieldwork/storefront");
  const prepared = await request("POST", finding.id, {
    repository: "https://github.com/fieldwork/storefront.git",
  });
  assert.equal(prepared.status, 200);
  const draft = await prepared.json(),
    url = new URL(draft.url);
  assert.equal(url.origin, "https://github.com");
  assert.equal(url.pathname, "/fieldwork/storefront/issues/new");
  assert.equal(url.searchParams.get("title"), finding.title);
  assert.equal(url.searchParams.get("body"), draft.body);
  assert.equal(draft.bodyIncluded, true);
  assert(draft.body.includes(finding.steps));
  const { slug, code } = (
    await app.pool.query(
      "SELECT lux_workspace_slug(owner) AS slug,data->>'code' AS code FROM lux_records WHERE owner=$1 AND kind='finding' AND id=$2",
      [app.owner, finding.id],
    )
  ).rows[0];
  assert.equal(report.sourceUrl, `${app.origin}/#finding/${finding.id}`);
  assert(slug && code);
  for (const body of [report.body, draft.body]) {
    assert(!body.includes(`/${slug}/`));
    assert(!body.includes(code));
  }
  assert(draft.body.includes(report.sourceUrl));
  await app.store.update("finding", finding.id, {
    surface:
      "https://fieldwork.example/checkout?token=do-not-export&email=private@example.test",
  });
  const safe = await (
    await request("POST", finding.id, { repository: "fieldwork/storefront" })
  ).json();
  assert(!safe.body.includes("do-not-export"));
  assert(!safe.body.includes("private@example.test"));
  await app.store.update("finding", finding.id, {
    surface: finding.surface,
    status: "suspected",
  });
  assert.equal((await request("GET", finding.id)).status, 200);
  await app.store.update("finding", finding.id, { status: "rejected" });
  assert.equal((await request("GET", finding.id)).status, 409);
  // Hosted runs save every bug this way, so the browser steps below use it.
  await app.store.update("finding", finding.id, { status: "suspected" });
  await app.store.update("finding", finding.id, {
    title: "Checkout & shipping? title=wrong #fragment",
  });
  const escaped = await (
    await request("POST", finding.id, { repository: "fieldwork/storefront" })
  ).json();
  assert.equal(
    new URL(escaped.url).searchParams.get("title"),
    "Checkout & shipping? title=wrong #fragment",
  );
  await app.store.update("finding", finding.id, { title: finding.title });
  const retainedProject = await app.store.get("project", app.project.id);
  await app.pool.query(
    "DELETE FROM lux_records WHERE owner=$1 AND kind='project' AND id=$2",
    [app.owner, app.project.id],
  );
  assert.equal((await request("GET", finding.id)).status, 200);
  await app.pool.query(
    "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'project',$2,$3)",
    [app.owner, app.project.id, retainedProject],
  );
  await app.store.update("finding", finding.id, {
    steps:
      finding.steps +
      '\n\n<img src="https://untrusted.example/image" onerror="window.reportExecuted=true">\n[Run script](javascript:alert(1))',
  });
  const hostile = await browser.newPage({
      viewport: { width: 1440, height: 960 },
    }),
    outside: string[] = [];
  await hostile.route("https://untrusted.example/**", (route) => {
    outside.push(route.request().url());
    return route.fulfill({ status: 204 });
  });
  await hostile.goto(`${app.origin}/#finding/${finding.id}`);
  await pickInFindingMenu(hostile, "GitHub issue");
  const hostileDialog = hostile.getByRole("dialog", {
    name: "GitHub issue",
    exact: true,
  });
  await hostileDialog.getByLabel("Repository", { exact: true }).waitFor();
  assert.equal(
    await hostileDialog.locator("img,a[href^='javascript:']").count(),
    0,
  );
  assert.deepEqual(outside, []);
  assert.equal(
    await hostile.evaluate(() => Reflect.get(window, "reportExecuted")),
    undefined,
  );
  await hostile.close();
  await app.store.update("finding", finding.id, { steps: finding.steps });
  checks.push(
    "REST with read scope: authorization, confirmed finding gate, repository normalization and path rejection, sanitized surface, exact prefilled body and private Lux source link.",
  );
  for (const width of [1440, 390])
    for (const theme of ["dark", "light"] as const) {
      const page = await browser.newPage({
        viewport: { width, height: 960 },
        colorScheme: theme,
        reducedMotion: "reduce",
        hasTouch: width === 390,
        permissions: ["clipboard-read", "clipboard-write"],
      });
      await page.addInitScript(
        (mode) =>
          window.addEventListener("DOMContentLoaded", () => {
            document.documentElement.dataset.mode = mode;
            document.documentElement.style.colorScheme = mode;
          }),
        theme,
      );
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const audit = async (state: string) => {
        const report = await checkPage(page, policy),
          controls = await reviewBoxlessControlContrast(page, report.findings),
          measured = new Set(controls.map((p) => p.selector));
        const contrastProof = [
          ...controls,
          ...(await reviewUnmeasuredContrast(
            page,
            report.findings.filter((f) => !measured.has(f.selector)),
          )),
        ];
        for (const p of contrastProof) measured.add(p.selector);
        await writeFile(
          `${output}/${width}-${theme}-${state}.json`,
          JSON.stringify({ ...report, contrastProof }, null, 2),
        );
        assert.deepEqual(
          report.findings.filter((f) => !measured.has(f.selector)),
          [],
          state,
        );
        await page.screenshot({
          path: `${output}/${width}-${theme}-${state}.png`,
          fullPage: false,
        });
      };
      await page.goto(`${app.origin}/#finding/${finding.id}`);
      app.failNext(`/${finding.id}/github-issue`);
      await pickInFindingMenu(page, "GitHub issue");
      const dialog = page.getByRole("dialog", {
        name: "GitHub issue",
        exact: true,
      });
      await dialog
        .getByRole("button", { name: "Retry", exact: true })
        .waitFor();
      await audit("load-error");
      await dialog.getByRole("button", { name: "Retry", exact: true }).click();
      const repository = dialog.getByLabel("Repository", { exact: true });
      await repository.waitFor();
      assert.equal(await repository.inputValue(), "fieldwork/storefront");
      await audit("draft");
      await repository.fill("fieldwork/payments");
      const open = dialog.getByRole("link", {
        name: "Open GitHub draft",
        exact: true,
      });
      assert.equal(
        new URL((await open.getAttribute("href"))!).pathname,
        "/fieldwork/payments/issues/new",
      );
      await repository.fill("fieldwork/..");
      await repository.blur();
      await dialog.getByRole("alert").waitFor();
      assert.equal(
        await dialog
          .getByRole("link", { name: "Open GitHub draft", exact: true })
          .count(),
        0,
      );
      await audit("invalid-repository");
      await repository.fill("fieldwork/storefront");
      await page.context().route("https://github.com/**", (route) =>
        route.fulfill({
          status: 200,
          contentType: "text/html",
          body: "<title>GitHub issue form fixture</title><h1>Review issue</h1>",
        }),
      );
      await dialog
        .getByRole("link", { name: "Open GitHub draft", exact: true })
        .focus();
      const [external] = await Promise.all([
        page.waitForEvent("popup"),
        page.keyboard.press("Enter"),
      ]);
      await external.waitForURL("https://github.com/**");
      assert.equal(
        new URL(external.url()).searchParams.get("title"),
        finding.title,
      );
      assert.equal(await external.evaluate(() => window.opener === null), true);
      await external.close();
      await page.keyboard.press("Escape");
      await page
        .getByRole("button", { name: "More actions", exact: true })
        .evaluate((el) => {
          if (document.activeElement !== el)
            throw new Error("More trigger lost focus");
        });
      const longSteps =
        "Open checkout and retain the saved delivery address. ".repeat(400);
      await app.store.update("finding", finding.id, { steps: longSteps });
      await pickInFindingMenu(page, "GitHub issue");
      await dialog
        .getByRole("button", { name: "Copy full report", exact: true })
        .waitFor();
      await dialog
        .getByRole("button", { name: "Copy full report", exact: true })
        .click();
      const copied = await page.evaluate(() => navigator.clipboard.readText());
      assert(copied.includes(longSteps));
      assert(
        (await dialog
          .getByRole("link", { name: "Open GitHub draft", exact: true })
          .getAttribute("href"))!.length <= 7500,
      );
      await audit("long-report");
      await page.evaluate(() =>
        Object.defineProperty(navigator.clipboard, "writeText", {
          configurable: true,
          value: () => Promise.reject(new Error("Denied")),
        }),
      );
      await dialog
        .getByRole("button", { name: "Copy full report", exact: true })
        .click();
      const markdown = dialog.getByLabel("Report Markdown", { exact: true });
      await markdown.waitFor();
      assert((await markdown.inputValue()).includes(longSteps));
      await audit("manual-copy");
      await page.keyboard.press("Escape");
      await app.store.update("finding", finding.id, { steps: finding.steps });
      assert.equal(
        await page.evaluate(
          () => document.documentElement.scrollWidth > innerWidth,
        ),
        false,
      );
      assert.deepEqual(errors, []);
      checks.push(
        `${width}px ${theme}: retry, suggested repository, live destination changes, invalid path recovery, safe external draft opening, full long-report copy and clipboard-denial fallback.`,
      );
      await page.close();
    }
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        passed: true,
        command:
          "node --import ./test/offline-openai.ts test/finding-github-issue-browser.ts",
        source:
          "Browser and REST -> real hosted handlers -> PostgreSQL. GitHub's destination page is intercepted; no real issue is published.",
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
