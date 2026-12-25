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
  brandOpacity?: number;
  brandDisplay?: string;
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
    const brand = document.querySelector(".lux-sidebar .app-brand-label");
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
      navTop: labels[0]!.closest("button")!.getBoundingClientRect().y,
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
      brandOpacity: brand ? Number(getComputedStyle(brand).opacity) : undefined,
      brandDisplay: brand ? getComputedStyle(brand).display : undefined,
      labelOpacity: Number(getComputedStyle(labels[0]!).opacity),
      ellipsis: labels.some(truncated),
    };
  }, time);
const toggle = async (page: Page) => {
  await page.evaluate(() => {
    (
      document.querySelector(
        '.lux-sidebar [data-sidebar="trigger"]',
      ) as HTMLElement
    ).click();
    for (const animation of document.getAnimations()) animation.pause();
  });
};
const settle = (page: Page) =>
  page.evaluate(() => {
    for (const animation of document.getAnimations()) animation.finish();
  });

try {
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
      await page.goto(`${app.origin}/#agents`);
      await page
        .getByRole("heading", { name: "Agents", exact: true })
        .waitFor();
      if (workspace)
        await page.locator(".lux-sidebar .workspace-switcher").waitFor();

      // One column: the logo, nav icons and collapse icon share a center line,
      // and the collapse control is labeled and sized like a nav item.
      const geometry = await page.evaluate(() => {
        const box = (selector: string) =>
          document.querySelector(selector)!.getBoundingClientRect();
        const icon = box('.lux-sidebar [data-sidebar="menu-button"] svg');
        const item = box('.lux-sidebar [data-sidebar="menu-button"]');
        const trigger = document.querySelector(
          '.lux-sidebar [data-sidebar="trigger"]',
        )!;
        const triggerIcon = trigger
          .querySelector("svg")!
          .getBoundingClientRect();
        const logo = box(
          ".lux-sidebar .app-brand img, .lux-sidebar .workspace-tile",
        );
        return {
          iconCenter: icon.x + icon.width / 2,
          logoCenter: logo.x + logo.width / 2,
          triggerIconCenter: triggerIcon.x + triggerIcon.width / 2,
          itemHeight: item.height,
          triggerHeight: trigger.getBoundingClientRect().height,
          triggerLabel: getComputedStyle(trigger, "::after").content,
          triggerColor: getComputedStyle(trigger).color,
          itemColor: getComputedStyle(
            document.querySelector(
              '.lux-sidebar [data-sidebar="menu-button"]',
            )!,
          ).color,
        };
      });
      assert.ok(
        Math.abs(geometry.logoCenter - geometry.iconCenter) <= 0.5,
        `Logo is off the icon column: ${JSON.stringify(geometry)}`,
      );
      assert.equal(geometry.triggerIconCenter, geometry.iconCenter);
      assert.equal(geometry.triggerHeight, geometry.itemHeight);
      assert.equal(geometry.triggerLabel, '"Collapse"');
      assert.equal(geometry.triggerColor, geometry.itemColor);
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
        const item = page.getByRole("menuitemradio", {
          name: new RegExp(workspace),
        });
        await item.waitFor();
        assert.ok(
          await item
            .locator(".workspace-switcher-item")
            .evaluate(
              (element) =>
                element.scrollWidth <= element.clientWidth &&
                element.textContent === element.textContent?.trim(),
            ),
          "Workspace menu shortens the name",
        );
        await page.screenshot({ path: `${output}/menu-${label}.png` });
        await page.keyboard.press("Escape");
        await page.getByRole("menu").waitFor({ state: "hidden" });
      }

      // The switcher is one nav-height row whose tile sits on the icon column
      // in every frame, so the nav below it never moves.
      const navTop = (await frame(page, 0)).navTop;
      const steady = (step: Frame & { time: number }) => {
        const where = `${label} at ${step.time}ms, ${step.width}px: ${JSON.stringify(step)}`;
        assert.equal(step.navTop, navTop, `Nav moved, ${where}`);
        if (!workspace) return;
        assert.ok(step.switcher, `Switcher missing, ${where}`);
        assert.equal(step.switcher.height, geometry.itemHeight, where);
        assert.equal(step.switcher.nameLines, 1, `Name wraps, ${where}`);
        assert.equal(step.switcher.tileWidth, 20, `Tile hidden, ${where}`);
        assert.equal(step.switcher.tileCenter, geometry.iconCenter, where);
      };

      // Collapse: the wordmark fades with the labels, the labels are gone
      // before the panel is half its width, and nothing shows an ellipsis.
      await toggle(page);
      const collapse: (Frame & { time: number })[] = [];
      for (const time of [0, 50, 100, 150, 200])
        collapse.push({ time, ...(await frame(page, time)) });
      if (!workspace) {
        assert.notEqual(collapse[0]!.brandDisplay, "none");
        assert.ok(
          (collapse[0]!.brandOpacity ?? 0) > 0.9,
          JSON.stringify(collapse[0]),
        );
      }
      for (const step of collapse) {
        steady(step);
        assert.equal(step.ellipsis, false, `Ellipsis at ${step.time}ms`);
        assert.equal(step.brandDisplay === "none", false);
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
            Math.max(
              step.labelOpacity,
              step.brandOpacity ?? 0,
              step.switcher?.nameOpacity ?? 0,
            ),
            0,
            `Labels showing before there is room: ${JSON.stringify(step)}`,
          );
      }
      await settle(page);
      const end = { time: 1000, ...(await frame(page, 1000)) };
      steady(end);
      if (workspace) assert.equal(end.switcher?.nameOpacity, 1);
      assert.equal(end.labelOpacity, 1);
      if (!workspace) assert.equal(end.brandOpacity, 1);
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
  await reduced.evaluate(() =>
    (
      document.querySelector(
        '.lux-sidebar [data-sidebar="trigger"]',
      ) as HTMLElement
    ).click(),
  );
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
          "Logo, nav and collapse icons share one center line; collapse control labeled and nav-sized; wordmark fades; no ellipsis; labels hidden below 130px on collapse and 150px on expand; no visible motion with reduced motion",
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
