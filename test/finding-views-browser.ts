// Failures: filters lost on refresh/share, stale view reads after workspace
// changes, private views leaking to another reader, duplicate names, lost drafts
// on failed saves, edits overwriting the source view, inaccessible phone actions.
import { pickInFindingsMenu } from "./findings-page.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { chromium } from "playwright";
import { findingFeatureFixture } from "./finding-feature-fixture.ts";
import { checkPage } from "./ui-audit.ts";
import {
  reviewUnmeasuredContrast,
  reviewBoxlessControlContrast,
} from "./ui-contrast.ts";
import policy from "../ui-policy.json" with { type: "json" };

const app = await findingFeatureFixture();
const browser = await chromium.launch();
const output = "test-results/finding-views";
await mkdir(output, { recursive: true });
const checks: string[] = [];
try {
  const id = randomUUID(),
    body = {
      name: "Checkout blockers",
      query: { severity: "high", projectId: app.project.id },
      workspaceOwner: app.owner,
    };
  const request = (
    method: string,
    path: string,
    data: unknown,
    token = "write",
  ) =>
    fetch(app.origin + "/api/v1" + path, {
      method,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(data),
    });
  assert.equal(
    (await request("PUT", `/findings/views/${id}`, body, "read")).status,
    403,
  );
  assert.equal(
    (await request("PUT", `/findings/views/${id}`, body)).status,
    200,
  );
  assert.equal(
    (await request("PUT", `/findings/views/${id}`, body)).status,
    200,
  );
  assert.equal(
    (
      await request("PUT", `/findings/views/${randomUUID()}`, {
        ...body,
        name: " checkout BLOCKERS ",
      })
    ).status,
    409,
  );
  assert.equal(
    (await request("PUT", `/findings/views/${id}`, body, "other")).status,
    403,
  );
  assert.equal(
    (
      await request(
        "POST",
        "/findings/views/search",
        { workspaceOwner: app.owner },
        "other",
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await request("PUT", `/findings/views/${randomUUID()}`, {
        ...body,
        query: { unknown: true },
      })
    ).status,
    400,
  );
  await app.pool.query(
    "INSERT INTO lux_finding_team_members(owner,user_id,email,role) VALUES($1,'user_other','colleague@example.test','member')",
    [app.owner],
  );
  const colleagueViews = await request(
    "POST",
    "/findings/views/search",
    { workspaceOwner: app.owner },
    "other",
  );
  assert.deepEqual(await colleagueViews.json(), []);
  await app.pool.query(
    "DELETE FROM lux_finding_team_members WHERE owner=$1 AND user_id='user_other'",
    [app.owner],
  );
  checks.push(
    "Real REST handlers: bounded filters, idempotent saves, duplicate names, read-only and cross-account denial.",
  );
  for (const width of [1440, 768, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      const page = await browser.newPage({
        viewport: { width, height: 960 },
        colorScheme,
        reducedMotion: "reduce",
        permissions: ["clipboard-read", "clipboard-write"],
      });
      await page.addInitScript((mode) => {
        window.addEventListener("DOMContentLoaded", () => {
          document.documentElement.dataset.mode = mode;
          document.documentElement.style.colorScheme = mode;
        });
      }, colorScheme);
      const audit = async (state: string) => {
        const report = await checkPage(page, policy);
        const controlProof = await reviewBoxlessControlContrast(
          page,
          report.findings,
        );
        const controlSelectors = new Set(
          controlProof.map((item) => item.selector),
        );
        const contrastProof = [
          ...controlProof,
          ...(await reviewUnmeasuredContrast(
            page,
            report.findings.filter(
              (item) => !controlSelectors.has(item.selector),
            ),
          )),
        ];
        await writeFile(
          `${output}/${width}-${colorScheme}-${state}-lintapple.json`,
          JSON.stringify({ ...report, contrastProof }, null, 2),
        );
        const measured = new Set(contrastProof.map((item) => item.selector));
        assert.deepEqual(
          report.findings.filter((item) => !measured.has(item.selector)),
          [],
          state,
        );
        await page.screenshot({
          path: `${output}/${width}-${colorScheme}-${state}.png`,
          fullPage: true,
        });
      };
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      await page.goto(app.origin + "/#findings");
      await page.locator("[data-inbox-ready]").waitFor();
      await pickInFindingsMenu(page, "Saved views");
      await page
        .getByRole("button", { name: "Checkout blockers", exact: true })
        .click();
      await page.waitForFunction(
        () => document.querySelectorAll(".finding-list-row").length === 1,
      );
      assert(new URL(page.url()).hash.includes("severity=high"));
      await page.reload();
      await page
        .getByRole("button", {
          name: "Remove severity filter: High",
          exact: true,
        })
        .waitFor();
      await page.waitForFunction(
        () => document.querySelectorAll(".finding-list-row").length === 1,
      );
      const unassigned = new URL(page.url());
      unassigned.hash += "&assigneeId=";
      await page.goto(unassigned.href);
      await page
        .getByRole("button", {
          name: "Remove assignee filter: Unassigned",
          exact: true,
        })
        .waitFor();
      await page.reload();
      await page
        .getByRole("button", {
          name: "Remove assignee filter: Unassigned",
          exact: true,
        })
        .waitFor();
      // The rows already fit, so only the answer tells that this search ended.
      await Promise.all([
        page.waitForResponse((response) => {
          if (!response.url().endsWith("/api/findings/search")) return false;
          const query = response.request().postDataJSON();
          return query.severity === "high" && query.assigneeId === undefined;
        }),
        page
          .getByRole("button", {
            name: "Remove assignee filter: Unassigned",
            exact: true,
          })
          .click(),
      ]);
      await audit("filtered");
      await page.screenshot({
        path: `${output}/${width}-${colorScheme}-view.png`,
        fullPage: true,
      });
      await pickInFindingsMenu(page, "Copy view link");
      const shared = await page.evaluate(() => navigator.clipboard.readText());
      const recipient = await browser.newPage({
        viewport: { width, height: 960 },
        colorScheme,
      });
      await recipient.goto(shared);
      await recipient.waitForFunction(
        () => document.querySelectorAll(".finding-list-row").length === 1,
      );
      await recipient.close();
      await pickInFindingsMenu(page, "Save this view");
      const dialog = page.getByRole("dialog", {
        name: "Save view",
        exact: true,
      });
      const nameField = dialog.getByLabel("View name", { exact: true });
      await nameField.fill(`High priority ${width} ${colorScheme}`);
      let failures = 0;
      await page.route("**/api/findings/views/*", async (route) => {
        if (route.request().method() === "PUT") {
          await route.fulfill({
            status: 503,
            contentType: "application/json",
            body: JSON.stringify({
              error: failures
                ? "Still unavailable."
                : "Temporarily unavailable.",
            }),
          });
          if (++failures === 2) await page.unroute("**/api/findings/views/*");
        } else await route.continue();
      });
      await audit("save");
      const saveButton = dialog.getByRole("button", {
        name: "Save view",
        exact: true,
      });
      await saveButton.focus();
      await page.keyboard.press("Enter");
      await dialog.getByRole("alert").waitFor();
      assert(
        await saveButton.evaluate(
          (button) => button === document.activeElement,
        ),
      );
      await audit("save-error");
      assert.equal(
        await dialog.getByLabel("View name", { exact: true }).inputValue(),
        `High priority ${width} ${colorScheme}`,
      );
      await nameField.focus();
      await page.keyboard.press("Enter");
      await dialog
        .getByRole("alert")
        .filter({ hasText: "Still unavailable." })
        .waitFor();
      assert(
        await nameField.evaluate((field) => field === document.activeElement),
      );
      await page.keyboard.press("Enter");
      await dialog.waitFor({ state: "hidden" });
      await pickInFindingsMenu(page, "Saved views");
      await page
        .getByRole("button", {
          name: `Rename High priority ${width} ${colorScheme}`,
          exact: true,
        })
        .click();
      await page
        .getByLabel("View name", { exact: true })
        .fill(`Saved ${width} ${colorScheme}`);
      await page
        .getByRole("dialog")
        .getByRole("button", { name: "Save name", exact: true })
        .click();
      await pickInFindingsMenu(page, "Saved views");
      await page
        .getByRole("button", {
          name: `Delete Saved ${width} ${colorScheme}`,
          exact: true,
        })
        .click();
      await audit("delete");
      const deleteButton = page
        .getByRole("dialog")
        .getByRole("button", { name: "Delete view", exact: true });
      await page.route(
        "**/api/findings/views/*",
        (route) => {
          assert.equal(route.request().method(), "DELETE");
          return route.fulfill({
            status: 503,
            json: { error: "Temporarily unavailable." },
          });
        },
        { times: 1 },
      );
      await deleteButton.focus();
      await page.keyboard.press("Enter");
      await page.getByRole("dialog").getByRole("alert").waitFor();
      assert(
        await deleteButton.evaluate(
          (button) => button === document.activeElement,
        ),
      );
      await page.keyboard.press("Enter");
      await page
        .getByRole("button", {
          name: `Saved ${width} ${colorScheme}`,
          exact: true,
        })
        .waitFor({ state: "hidden" });
      // The row is also hidden while the delete is running, and the dialog
      // ignores Escape until it ends. Wait for the list that follows it.
      await page
        .getByRole("button", { name: "Checkout blockers", exact: true })
        .waitFor();
      await audit("list");
      await page.screenshot({
        path: `${output}/${width}-${colorScheme}-views.png`,
        fullPage: true,
      });
      await page.keyboard.press("Escape");
      await page
        .getByRole("button", { name: /^Filter and view/ })
        .evaluate((el) => {
          assertFocus(el);
          function assertFocus(e: Element) {
            if (document.activeElement !== e)
              throw new Error("The menu button lost focus");
          }
        });
      assert.equal(
        await page.evaluate(
          () => document.documentElement.scrollWidth > innerWidth,
        ),
        false,
      );
      await page.goto(app.origin + "/#findings?severity=invalid");
      await page
        .getByRole("button", { name: "Reset view", exact: true })
        .waitFor();
      await page
        .getByRole("button", { name: "Reset view", exact: true })
        .click();
      await page.waitForFunction(
        () => document.querySelectorAll(".finding-list-row").length === 2,
      );
      await pickInFindingsMenu(page, "Saved views");
      await page
        .getByRole("button", { name: "Delete Checkout blockers", exact: true })
        .click();
      await page
        .getByRole("dialog")
        .getByRole("button", { name: "Delete view", exact: true })
        .click();
      await page
        .getByText(
          "No saved views yet. Filter your findings, then choose Save this view.",
          { exact: true },
        )
        .waitFor();
      await audit("empty");
      await page.keyboard.press("Escape");
      assert.equal(
        (await request("PUT", `/findings/views/${id}`, body)).status,
        200,
      );
      assert.deepEqual(errors, []);
      checks.push(
        `${width}px ${colorScheme}: open, reload, share, save failure/retry, rename, delete, focus and Lintapple.`,
      );
      await page.close();
    }
  assert.equal(
    (
      await request(
        "DELETE",
        `/findings/views/${id}`,
        { workspaceOwner: app.owner },
        "read",
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await request("DELETE", `/findings/views/${id}`, {
        workspaceOwner: app.owner,
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await request("DELETE", `/findings/views/${id}`, {
        workspaceOwner: app.owner,
      })
    ).status,
    200,
  );
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        passed: true,
        command:
          "node --import ./test/offline-openai.ts test/finding-views-browser.ts",
        source:
          "Browser -> production finding handlers -> PostgreSQL; synthetic identity and findings; no model calls.",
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
