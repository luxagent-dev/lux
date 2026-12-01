import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { build } from "esbuild";
import type { Browser } from "playwright";
import { checkPage } from "./ui-audit.ts";

// Exercise the real Dashboard account-action slot without a live Clerk session.
// Authentication itself is covered by hosted-browser.ts.
export async function verifyMobileSettings(
  browser: Browser,
  origin: string,
  output: string,
) {
  const bootstrap = await build({
    stdin: {
      contents: `import React from 'react';import{createRoot}from'react-dom/client';import{Dashboard}from ${JSON.stringify(resolve("web/app.tsx"))};createRoot(document.getElementById('root')).render(<Dashboard accountAction={<button className="account-action">Sign out</button>}/>);`,
      resolveDir: process.cwd(),
      loader: "tsx",
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    define: { "process.env.NODE_ENV": '"production"' },
  });
  const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
  const receipts = [];
  for (const colorScheme of ["dark", "light"] as const)
    for (const viewport of [
      { width: 390, height: 844 },
      { width: 390, height: 660 },
      { width: 320, height: 568 },
      { width: 180, height: 844 },
    ]) {
      const context = await browser.newContext({
        viewport,
        deviceScaleFactor: 2,
        colorScheme,
        reducedMotion: viewport.width === 180 ? "reduce" : "no-preference",
      });
      try {
        await context.route("**/app.js", (route) =>
          route.fulfill({
            contentType: "text/javascript",
            body: bootstrap.outputFiles[0]!.text,
          }),
        );
        await context.route("**/api/state*", async (route) => {
          const response = await route.fetch();
          await route.fulfill({
            response,
            json: { ...(await response.json()), hosted: true, operator: true },
          });
        });
        const page = await context.newPage();
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        page.setDefaultTimeout(10000);
        await page.goto(origin + "/#feed");
        await page.locator("[data-feed-ready]").waitFor();
        const trigger = page.locator(".mobile-menu-bar button").last();
        const tabs = () =>
          page.locator(".mobile-menu-bar button").evaluateAll((buttons) =>
            buttons.map((button) => {
              const box = button.getBoundingClientRect();
              return {
                x: box.x,
                y: box.y,
                width: box.width,
                height: box.height,
              };
            }),
          );
        const before = await tabs();
        await trigger.focus();
        await page.keyboard.press("Enter");
        const dialog = page.getByRole("dialog", {
          name: "Settings",
          exact: true,
        });
        await page.screenshot({
          path: `${output}/${viewport.width}-${viewport.height}-${colorScheme}-settings.png`,
          animations: "disabled",
        });
        await dialog.waitFor();
        const close = dialog.getByRole("button", { name: "Close Settings" });
        await close.waitFor();
        assert.deepEqual(
          await tabs(),
          before,
          "Opening Settings must not move any tab.",
        );
        assert(
          await dialog.evaluate((element) =>
            element.contains(document.activeElement),
          ),
        );
        await close.focus();
        await page.keyboard.press("Tab");
        assert.equal(await page.locator(":focus").innerText(), "Admin");
        await close.focus();
        await page.keyboard.press("Shift+Tab");
        assert.equal(await page.locator(":focus").innerText(), "Sign out");
        await page.keyboard.press("Tab");
        assert.equal(
          await close.evaluate((element) => element === document.activeElement),
          true,
        );
        assert(
          await page
            .locator("main")
            .evaluate((element) => Boolean(element.closest("[inert]"))),
        );
        const geometry = await dialog.evaluate((element) => {
          const box = element.getBoundingClientRect();
          const label = element.querySelector(".mobile-menu-row > span")!;
          const signout = element.querySelector(".account-action")!;
          const textX = (node: Element) => {
            const range = document.createRange();
            range.selectNodeContents(node);
            return range.getBoundingClientRect().x;
          };
          return {
            x: box.x,
            y: box.y,
            right: box.right,
            bottom: box.bottom,
            actionLabelX: textX(label),
            signoutLabelX: textX(signout),
            noHorizontalOverflow: element.scrollWidth <= element.clientWidth,
          };
        });
        assert(geometry.x >= 0 && geometry.right <= viewport.width);
        assert(geometry.y >= 0 && geometry.bottom <= before[0]!.y - 8);
        assert(geometry.noHorizontalOverflow);
        assert(Math.abs(geometry.actionLabelX - geometry.signoutLabelX) < 1);
        for (const button of await dialog.getByRole("button").all()) {
          await button.scrollIntoViewIfNeeded();
          const box = (await button.boundingBox())!;
          assert(
            box.width >= 44 && box.height >= 44,
            "Settings needs 44px touch targets.",
          );
          assert(
            box.y >= geometry.y && box.y + box.height <= geometry.bottom + 1,
          );
        }
        const report = await checkPage(page, policy);
        const affected = await page.evaluate(
          (findings) =>
            findings.filter((finding) =>
              document
                .querySelector(finding.selector)
                ?.closest(".mobile-settings-dialog"),
            ),
          report.findings,
        );
        await writeFile(
          `${output}/${viewport.width}-${viewport.height}-${colorScheme}-settings.json`,
          JSON.stringify(
            {
              report,
              scrollers: await dialog.evaluate((element) =>
                [element, ...element.querySelectorAll("div")].map((node) => ({
                  className: node.className,
                  height: node.clientHeight,
                  scrollHeight: node.scrollHeight,
                  scrollTop: node.scrollTop,
                })),
              ),
            },
            null,
            2,
          ),
        );
        assert.deepEqual(affected, []);
        await close.focus();
        const settled = (await dialog.boundingBox())!;
        assert.equal(
          settled.y,
          geometry.y,
          "Scrolling the list must not resize its sheet.",
        );
        await page.screenshot({
          path: `${output}/${viewport.width}-${viewport.height}-${colorScheme}-settings.png`,
          animations: "disabled",
        });
        await page.keyboard.press("Escape");
        await dialog.waitFor({ state: "hidden" });
        assert(
          await trigger.evaluate(
            (element) => element === document.activeElement,
          ),
        );
        assert(
          await page
            .locator("main")
            .evaluate((element) => !element.closest("[inert]")),
        );
        await trigger.click();
        await close.click();
        await dialog.waitFor({ state: "hidden" });
        assert(
          await trigger.evaluate(
            (element) => element === document.activeElement,
          ),
        );
        await trigger.click();
        await dialog.waitFor();
        await page.mouse.click(4, 4);
        await dialog.waitFor({ state: "hidden" });
        assert(
          await trigger.evaluate(
            (element) => element === document.activeElement,
          ),
        );
        await trigger.click();
        await dialog
          .getByRole("button", { name: "Workspace", exact: true })
          .click();
        const workspace = page.getByRole("dialog", {
          name: "Workspace",
          exact: true,
        });
        await workspace.waitFor();
        assert(
          await workspace.evaluate((element) =>
            element.contains(document.activeElement),
          ),
        );
        await workspace
          .getByRole("button", { name: "Close Workspace" })
          .click();
        await workspace.waitFor({ state: "hidden" });
        assert(
          await trigger.evaluate(
            (element) => element === document.activeElement,
          ),
        );
        await trigger.click();
        await dialog.waitFor();
        await page.setViewportSize({ width: 1440, height: 900 });
        await dialog.waitFor({ state: "hidden" });
        await page
          .getByRole("button", { name: "Settings", exact: true })
          .click();
        await page.getByRole("menu").waitFor();
        await page.keyboard.press("Escape");
        assert.deepEqual(errors, []);
        receipts.push({
          viewport,
          colorScheme,
          geometry,
          unchangedTabs: before,
          navigationFindings: affected,
          otherFindings: report.findings,
          passed: true,
        });
      } finally {
        await context.close();
      }
    }
  await writeFile(
    `${output}/settings-sheet.json`,
    JSON.stringify(
      {
        command: "node test/workspace-navigation-browser.ts",
        fixture:
          "Real Dashboard with synthetic hosted/operator flags and a no-network Sign out button. Lux keeps its dark theme under both system color schemes. Portrait evidence is required for this mobile sheet.",
        expected:
          "Settings opens above stable tabs, aligns labels, contains and restores focus, hands focus to destinations, and remains reachable on short or zoomed phones.",
        receipts,
        passed: true,
      },
      null,
      2,
    ),
  );
  return receipts;
}
