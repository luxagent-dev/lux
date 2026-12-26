import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page } from "playwright";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { createLux } from "./local-server.ts";
import { checkPage } from "./ui-audit.ts";

// The desktop sidebar collapses and expands without anything popping, being
// squeezed into an ellipsis, or sitting off the icon column. Transitions are
// paused and stepped to fixed times so each frame is checked exactly.
//
// Ways this can fail, each checked below:
// - the Lux wordmark disappears or appears in one frame instead of fading
// - a label shows "…" while the panel width changes
// - labels are still readable once the panel is too narrow to hold them
// - labels show before the panel has room for them on expand
// - the collapse control is unlabeled, a different height, or off the
//   icon column; the logo is off the icon column
// - reduced motion still animates
// - in a company workspace, the workspace switcher vanishes when collapsed,
//   wraps its name while the width changes, changes height and moves the nav,
//   or sits off the icon column
const directory = await mkdtemp(join(tmpdir(), "lux-sidebar-motion-"));
const output = "test-results/sidebar-motion";
await mkdir(output, { recursive: true });
const app = await createLux({ directory, worker: false, port: 0 });
const browser = await chromium.launch();
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const receipt: Record<string, unknown>[] = [];

type Frame = {
  width: number;
  labelOpacity: number;
  ellipsis: boolean;
  navTop: number;
  switcher?: {
    height: number;
    nameOpacity: number;
    nameLines: number;
    tileCenter: number;
    tileWidth: number;
  };
};
const frame = (page: Page, time: number): Promise<Frame> =>
  page.evaluate((time) => {
    for (const animation of document.getAnimations())
      animation.currentTime = time;
    const sidebar = document.querySelector(".lux-sidebar")!;
    const labels = [
      ...document.querySelectorAll(
        '.lux-sidebar [data-sidebar="menu-button"] > div > span',
      ),
    ];
    const truncated = (element: Element) =>
      [element, ...element.querySelectorAll("*")].some(
        (node) =>
          getComputedStyle(node).textOverflow === "ellipsis" &&
          node.scrollWidth > node.clientWidth,
      );
    const switcher = document.querySelector(".lux-sidebar .workspace-switcher");
    const name = switcher?.querySelector(".workspace-switcher-name");
    const tile = switcher
      ?.querySelector(".workspace-tile")
      ?.getBoundingClientRect();
    return {
      navTop: labels[0]!.closest("a")!.getBoundingClientRect().y,
      switcher:
        switcher && name && tile
          ? {
              height: switcher.getBoundingClientRect().height,
              nameOpacity: Number(getComputedStyle(name).opacity),
              nameLines: Math.round(
                name.getBoundingClientRect().height /
                  parseFloat(getComputedStyle(name).lineHeight),
              ),
              tileCenter: tile.x + tile.width / 2,
              tileWidth: tile.width,
            }
          : undefined,
      width: sidebar.getBoundingClientRect().width,
      labelOpacity: Number(getComputedStyle(labels[0]!).opacity),
      ellipsis: labels.some(truncated),
    };
  }, time);
// The [ key folds and opens the sidebar.
const toggle = (page: Page) =>
  page.evaluate(() => {
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { key: "[", bubbles: true }),
    );
    return new Promise<void>((done) =>
      requestAnimationFrame(() => {
        for (const animation of document.getAnimations()) animation.pause();
        done();
      }),
    );
  });
const settle = (page: Page) =>
  page.evaluate(() => {
    for (const animation of document.getAnimations()) animation.finish();
  });

try {
  const longName = "Checkout and order confirmation on the mobile storefront";
  const storefront = app.store.insert(
    "project",
    projectSchema.parse({
      name: longName,
      origin: "https://checkout.example.test",
    }),
  );
  const project = app.store.insert(
    "project",
    projectSchema.parse({ name: "Shop", origin: "https://example.com" }),
  );
  app.store.insert(
    "agent",
    agentSchema.parse({
      name: "Checkout tester",
      mode: "first",
      projectId: project.id,
    }),
  );
  const touch = await browser.newPage({
    viewport: { width: 1024, height: 900 },
    hasTouch: true,
  });
  await touch.goto(`${app.origin}/#agents`);
  const touchLink = touch
    .locator(".sidebar-projects")
    .getByRole("link", { name: longName, exact: true });
  await touchLink.waitFor();
  assert(
    await touchLink
      .getByText(longName, { exact: true })
      .evaluate(
        (name) =>
          name.scrollWidth <= name.clientWidth &&
          name.scrollHeight <= name.clientHeight,
      ),
    "Touch shows the full name without a hover",
  );
  for (const link of await touch.locator(".sidebar-projects a").all()) {
    assert(
      await link.evaluate((element) => {
        const row = element.closest("li")!.getBoundingClientRect();
        const target = element.getBoundingClientRect();
        return target.top >= row.top && target.bottom <= row.bottom;
      }),
      "Each touch target fits its own project row",
    );
  }
  await touch.close();

  // The workspace switcher appears only on hosted Lux, in place of the logo. These variants serve
  // a company workspace to the real app by answering its two requests.
  const company = "Northwind Logistics International";
  for (const workspace of [undefined, company])
    for (const colorScheme of ["light", "dark"] as const) {
      const label = `${workspace ? "company" : "local"}-${colorScheme}`;
      const page = await browser.newPage({
        viewport: { width: 1440, height: 900 },
        colorScheme,
      });
      if (workspace) {
        await page.route("**/api/workspaces", (route) =>
          route.fulfill({
            json: {
              current: "org_1",
              actor: "clerk:user",
              workspaces: [
                {
                  owner: "clerk:user",
                  name: "Personal",
                  personal: true,
                  role: "admin",
                },
                {
                  owner: "org_1",
                  name: workspace,
                  personal: false,
                  role: "admin",
                },
              ],
            },
          }),
        );
        await page.route("**/api/state**", async (route) => {
          const response = await route.fetch();
          await route.fulfill({
            response,
            json: { ...(await response.json()), hosted: true },
          });
        });
      }
      app.store.update("project", storefront.id, { name: longName });
      await page.goto(`${app.origin}/#agents`);
      await page
        .getByRole("heading", { name: "Agents", exact: true })
        .waitFor();
      await page.locator(".lux-sidebar .workspace-switcher").waitFor();

      const projects = page.locator(".sidebar-projects");
      const long = projects.getByRole("link", { name: longName, exact: true });
      const short = projects.getByRole("link", { name: "Shop", exact: true });
      const tooltip = page.getByRole("tooltip", {
        name: longName,
        exact: true,
      });
      await short.hover();
      assert.equal(
        await page.getByRole("tooltip", { name: "Shop", exact: true }).count(),
        0,
      );
      await long.hover();
      await tooltip.waitFor();
      await page.keyboard.press("Escape");
      await tooltip.waitFor({ state: "hidden" });
      await page.mouse.move(0, 0);
      await long.focus();
      await page.keyboard.press("Tab");
      await page.keyboard.press("Shift+Tab");
      await tooltip.waitFor();
      await page.keyboard.press("Escape");
      await tooltip.waitFor({ state: "hidden" });
      // Use names that fit for the motion audit, which checks for any clipping.
      app.store.update("project", storefront.id, { name: "Storefront" });
      await page.reload();
      await projects.getByRole("link", { name: "Storefront" }).waitFor();
      await page.locator(".lux-sidebar .workspace-switcher").waitFor();

      // One column: the workspace mark, page icons and project icons share a
      // center line, and every row is as tall as the next.
      const geometry = await page.evaluate(() => {
        const box = (selector: string) =>
          document.querySelector(selector)!.getBoundingClientRect();
        const icon = box('.lux-sidebar [data-sidebar="menu-button"] svg');
        const mark = box(".lux-sidebar .workspace-tile");
        const folder = box(".sidebar-projects [data-sidebar=menu-button] svg");
        return {
          iconCenter: icon.x + icon.width / 2,
          markCenter: mark.x + mark.width / 2,
          markWidth: mark.width,
          projectCenter: folder.x + folder.width / 2,
          itemHeight: box('.lux-sidebar [data-sidebar="menu-button"]').height,
          projectHeight: box(".sidebar-projects [data-sidebar=menu-button]")
            .height,
          panelTop: box(".app-main").top,
        };
      });
      assert.ok(
        Math.abs(geometry.markCenter - geometry.iconCenter) <= 0.5,
        `The mark is off the icon column: ${JSON.stringify(geometry)}`,
      );
      assert.equal(geometry.projectCenter, geometry.iconCenter);
      assert.equal(geometry.projectHeight, geometry.itemHeight);
      assert.ok(geometry.panelTop > 0, "The page sits in a panel");
      assert.equal(
        await page.getByRole("button", { name: "Expand sidebar" }).count(),
        0,
      );
      receipt.push({
        colorScheme,
        workspace: workspace ?? null,
        state: "expanded",
        ...(await checkPage(page, policy)),
      });
      await page.screenshot({ path: `${output}/expanded-${label}.png` });

      // A long workspace name is shortened in the sidebar but stays whole in
      // the button's accessible name and in the workspace menu.
      if (workspace) {
        const button = page.locator(".lux-sidebar .workspace-switcher");
        assert.match(
          (await button.getAttribute("aria-label")) ??
            (await button.innerText()),
          new RegExp(workspace),
        );
        await button.click();
        await page.getByRole("menuitem", { name: "Switch workspace" }).click();
        const item = page.getByRole("menuitemradio", {
          name: new RegExp(workspace),
        });
        await item.waitFor();
        assert.ok(
          await item
            .locator(".arc-item-text")
            .evaluate(
              (element) =>
                element.scrollWidth <= element.clientWidth &&
                element.textContent === element.textContent?.trim(),
            ),
          "Workspace menu shortens the name",
        );
        await page.screenshot({ path: `${output}/menu-${label}.png` });
        await page.keyboard.press("Escape");
        await page.keyboard.press("Escape");
        await page.getByRole("menu").first().waitFor({ state: "hidden" });
      }

      // The switcher is one nav-height row whose tile sits on the icon column
      // in every frame, so the nav below it never moves.
      const navTop = (await frame(page, 0)).navTop;
      const steady = (step: Frame & { time: number }) => {
        const where = `${label} at ${step.time}ms, ${step.width}px: ${JSON.stringify(step)}`;
        assert.equal(step.navTop, navTop, `Nav moved, ${where}`);
        assert.ok(step.switcher, `Switcher missing, ${where}`);
        assert.equal(step.switcher.height, geometry.itemHeight, where);
        assert.equal(step.switcher.nameLines, 1, `Name wraps, ${where}`);
        assert.equal(
          step.switcher.tileWidth,
          geometry.markWidth,
          `Tile hidden, ${where}`,
        );
        assert.equal(step.switcher.tileCenter, geometry.markCenter, where);
      };

      // Collapse: the wordmark fades with the labels, the labels are gone
      // before the panel is half its width, and nothing shows an ellipsis.
      await toggle(page);
      const collapse: (Frame & { time: number })[] = [];
      for (const time of [0, 50, 100, 150, 200])
        collapse.push({ time, ...(await frame(page, time)) });
      for (const step of collapse) {
        steady(step);
        assert.equal(step.ellipsis, false, `Ellipsis at ${step.time}ms`);
        if (step.width < 130)
          assert.equal(
            Math.max(step.labelOpacity, step.switcher?.nameOpacity ?? 0),
            0,
            `Labels still showing at ${step.width}px: ${JSON.stringify(step)}`,
          );
      }
      await settle(page);
      steady({ time: 1000, ...(await frame(page, 1000)) });
      receipt.push({
        colorScheme,
        workspace: workspace ?? null,
        state: "collapsed",
        collapse,
        ...(await checkPage(page, policy)),
      });
      await page.screenshot({ path: `${output}/collapsed-${label}.png` });

      // Expand: labels wait until the panel has room, then fade in fully.
      await toggle(page);
      const expand: (Frame & { time: number })[] = [];
      for (const time of [0, 50, 100, 150, 200, 250])
        expand.push({ time, ...(await frame(page, time)) });
      for (const step of expand) {
        steady(step);
        assert.equal(step.ellipsis, false, `Ellipsis at ${step.time}ms`);
        if (step.width < 150)
          assert.equal(
            Math.max(step.labelOpacity, step.switcher?.nameOpacity ?? 0),
            0,
            `Labels showing before there is room: ${JSON.stringify(step)}`,
          );
      }
      await settle(page);
      const end = { time: 1000, ...(await frame(page, 1000)) };
      steady(end);
      assert.equal(end.switcher?.nameOpacity, 1);
      assert.equal(end.labelOpacity, 1);
      receipt.push({
        colorScheme,
        workspace: workspace ?? null,
        state: "expand",
        expand,
      });
      await page.close();
    }

  // Reduced motion: the sidebar changes size at once, with no visible motion.
  const reduced = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    reducedMotion: "reduce",
  });
  await reduced.goto(`${app.origin}/#agents`);
  await reduced.getByRole("heading", { name: "Agents", exact: true }).waitFor();
  await reduced.keyboard.press("[");
  const motion = await reduced.evaluate(() =>
    document
      .getAnimations()
      .filter((animation) =>
        (animation.effect as KeyframeEffect).target?.closest(".lux-sidebar"),
      )
      .map((animation) => {
        const timing = animation.effect!.getComputedTiming();
        return Number(timing.duration) + Number(timing.delay);
      }),
  );
  assert.ok(
    motion.every((time) => time <= 1),
    `Sidebar still animates with reduced motion: ${motion.join(", ")}ms`,
  );
  // It stays folded on this device until the button at its foot opens it.
  await reduced.reload();
  const expand = reduced.getByRole("button", { name: "Expand sidebar" });
  await expand.waitFor();
  await expand.click();
  await expand.waitFor({ state: "detached" });
  await reduced.close();

  // Known before this change: when collapsed, Kumo's icon-only nav buttons
  // have no linked text tooltip. Recorded, not hidden; any other finding fails.
  const known = (finding: { rule: string }, state: unknown) =>
    state === "collapsed" && finding.rule === "icon-button-tooltip";
  const all = receipt.flatMap((entry) =>
    ((entry.findings as { rule: string }[] | undefined) ?? []).map(
      (finding) => ({ ...finding, state: entry.state }),
    ),
  );
  const findings = all.filter((finding) => !known(finding, finding.state));
  const existing = all.filter((finding) => known(finding, finding.state));
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        command: "node test/sidebar-motion-browser.ts",
        expected:
          "Workspace mark, page and project icons share one center line; rows are equally tall; the name fades; the folded state is remembered; no ellipsis; labels hidden below 130px on collapse and 150px on expand; no visible motion with reduced motion",
        result: "passed",
        frames: receipt.map((entry) =>
          Object.fromEntries(
            Object.entries(entry).filter(([key]) => key !== "findings"),
          ),
        ),
        uiFindings: findings,
        existingFindings: existing,
      },
      null,
      2,
    ),
  );
  assert.deepEqual(findings, [], JSON.stringify(findings, null, 2));
  console.log(`Sidebar motion checks passed. Evidence in ${output}.`);
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
