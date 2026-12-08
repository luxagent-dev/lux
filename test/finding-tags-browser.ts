// Failures: tags that differ only by case or spacing saved twice, empty, long or
// too many tags accepted, a tag filter matching a substring of another tag, an
// unchanged tag set writing activity, read tokens or other accounts changing
// tags, a tag change dropping state or priority, saved views losing the tag
// filter, and the detail editor losing a typed tag after a failed save.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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
const output = "test-results/finding-tags";
await mkdir(output, { recursive: true });
const checks: string[] = [];
const [first, second] = app.findings as [
  (typeof app.findings)[number],
  (typeof app.findings)[number],
];
const request = (
  method: string,
  path: string,
  data?: unknown,
  token = "write",
) =>
  fetch(app.origin + "/api/v1" + path, {
    method,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
const tag = (id: string, tags: string[], token = "write") =>
  request("PUT", `/findings/${id}/queue`, { tags }, token);
const search = async (body: unknown) =>
  (await (await request("POST", "/findings/search", body)).json()) as {
    total: number;
    tags: string[];
    items: { id: string; tags?: string[] }[];
  };
const tagActivity = async (id: string) =>
  (
    await app.pool.query(
      "SELECT from_value,to_value FROM lux_finding_activity WHERE owner=$1 AND finding_id=$2 AND kind='tags' ORDER BY created_at",
      [app.owner, id],
    )
  ).rows;
try {
  assert.equal((await tag(first.id, ["checkout"], "read")).status, 403);
  assert.equal((await tag(first.id, ["checkout"], "other")).status, 404);
  for (const invalid of [
    [""],
    ["   "],
    ["x".repeat(41)],
    Array.from({ length: 21 }, (_, i) => `tag-${i}`),
  ])
    assert.equal((await tag(first.id, invalid)).status, 400);
  await request("PUT", `/findings/${first.id}/queue`, { priority: "high" });
  assert.equal(
    (await tag(first.id, [" Checkout ", "checkout", "Payments"])).status,
    200,
  );
  const saved = await app.store.get("finding", first.id);
  assert.deepEqual(saved.tags, ["Checkout", "Payments"]);
  assert.equal(saved.priority, "high");
  assert.deepEqual(saved.evidenceIds, first.evidenceIds);
  assert.equal((await tagActivity(first.id)).length, 1);
  assert.equal((await tag(first.id, ["payments", "CHECKOUT"])).status, 200);
  assert.equal(
    (await tagActivity(first.id)).length,
    1,
    "A tag set that only changes case or order must not write activity.",
  );
  assert.equal((await tag(second.id, ["checkout-v2"])).status, 200);
  const byTag = await search({ tag: "checkout" });
  assert.deepEqual(
    byTag.items.map((item) => item.id),
    [first.id],
  );
  assert.deepEqual((await search({ tag: "CHECKOUT" })).total, 1);
  assert.deepEqual((await search({})).tags, [
    "Checkout",
    "checkout-v2",
    "Payments",
  ]);
  const viewId = randomUUID();
  const view = await request("PUT", `/findings/views/${viewId}`, {
    name: "Checkout bugs",
    query: { tag: "checkout" },
  });
  assert.ok(view.ok, await view.clone().text());
  const views = await (
    await request("POST", "/findings/views/search", {})
  ).json();
  assert.equal(JSON.stringify(views).includes(`"tag":"checkout"`), true);
  checks.push(
    "REST: authorization, validation, case-insensitive dedupe, unchanged-set activity, exact tag filter, workspace tag list, saved view with a tag.",
  );
  for (const width of [1440, 390])
    for (const theme of ["dark", "light"] as const) {
      await tag(second.id, ["checkout-v2"]);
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
          state,
        );
        await page.screenshot({
          path: `${output}/${width}-${theme}-${state}.png`,
          fullPage: true,
        });
      };
      await page.goto(app.origin + "/#findings");
      const row = page.locator(`[data-finding-id="${first.id}"]`);
      await row.getByText("Checkout", { exact: true }).waitFor();
      await row.getByText("+1", { exact: true }).waitFor();
      await audit("list");
      await page.getByRole("button", { name: /^Filters/ }).click();
      await page.getByLabel("Filter by tag").click();
      await page
        .getByRole("option", { name: "checkout-v2", exact: true })
        .click();
      await page.getByRole("button", { name: "Apply filters" }).click();
      await page
        .locator(`[data-finding-id="${first.id}"]`)
        .waitFor({ state: "detached" });
      await page.locator(`[data-finding-id="${second.id}"]`).waitFor();
      await page.goto(app.origin + `/#finding/${second.id}`);
      // The tag field is beside the report; nothing has to be opened first.
      const input = page.getByLabel("Add tag", { exact: true });
      await input.waitFor();
      app.failNext(`/${second.id}/queue`);
      await input.fill("Regression");
      await input.press("Enter");
      await page.getByRole("alert").waitFor();
      assert.equal(await input.inputValue(), "Regression");
      await input.press("Enter");
      await page
        .getByRole("button", { name: "Remove tag Regression", exact: true })
        .waitFor();
      assert.equal(await input.inputValue(), "");
      await audit("detail");
      await page
        .getByRole("button", { name: "Remove tag checkout-v2", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Remove tag checkout-v2", exact: true })
        .waitFor({ state: "detached" });
      assert.deepEqual((await app.store.get("finding", second.id)).tags, [
        "Regression",
      ]);
      assert.deepEqual(errors, []);
      checks.push(
        `${width}px ${theme}: tag chips in the list, tag filter, add after a failed save keeps the draft, remove.`,
      );
      await page.close();
    }
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        passed: true,
        command:
          "LUX_TEST_DATABASE_URL=… node scripts/test-suite.mjs browser test/finding-tags-browser.ts",
        source:
          "Browser and REST -> production handlers -> PostgreSQL. Synthetic findings; no paid providers or outbound deliveries.",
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
