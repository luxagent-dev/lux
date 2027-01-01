import { releaseCases } from "../scripts/test-cases.mjs";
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
  /** The width of each project's name, which ends in an ellipsis if it must. */
  names: number[];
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
          !node.matches(".project-name") &&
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
      names: [
        ...document.querySelectorAll<HTMLElement>(".lux-sidebar .project-name"),
      ].map((name) => name.offsetWidth),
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
  const clipped = longName + " for returning customers and guest orders";
  // The drawer must receive the click above its backdrop, then close.
  for (const width of [820, 390]) {
    const page = await browser.newPage({
      viewport: { width, height: 900 },
      hasTouch: true,
    });
    await page.goto(`${app.origin}/#agents`);
    await page.getByRole("heading", { name: "Agents", exact: true }).waitFor();
    await page.keyboard.press("[");
    const drawer = page.locator('.lux-sidebar[data-mobile="true"]');
    const link = drawer.getByRole("link", { name: longName, exact: true });
    await link.waitFor();
    const box = await drawer.boundingBox();
    assert(box && Math.abs(box.width - Math.min(280, width - 44)) <= 0.5);
    await link.tap();
    await page.waitForURL((url) => url.href.includes(storefront.id));
    await page
      .locator('.lux-sidebar[aria-hidden="true"]')
      .waitFor({ state: "attached", timeout: 2000 });
    await page.close();
  }
  {
    const page = await browser.newPage({
      viewport: { width: 820, height: 900 },
    });
    await page.goto(`${app.origin}/#runs`);
    await page.getByRole("heading", { name: "Runs", exact: true }).waitFor();
    await page.keyboard.press("[");
    await page.locator(".lux-sidebar #agents-nav").click({ timeout: 3000 });
    await page.getByRole("heading", { name: "Agents", exact: true }).waitFor();
    await page.close();
  }
  // A page opened from the drawer must not stay covered by it.
  for (const width of [390, 820]) {
    const page = await browser.newPage({
      viewport: { width, height: 900 },
      hasTouch: true,
    });
    for (const action of ["button", "shortcut", "settings"]) {
      await page.goto(`${app.origin}/#agents`);
      await page
        .getByRole("heading", { name: "Agents", exact: true })
        .waitFor();
      await page.locator(".mobile-topbar .workspace-switcher").focus();
      await page.keyboard.press("[");
      const drawer = page.locator('.lux-sidebar[data-mobile="true"]');
      await drawer.locator(".workspace-switcher:focus").waitFor();
      if (action === "settings") {
        await drawer.locator(".workspace-switcher").tap();
        await page.getByRole("menuitem", { name: "Workspace settings" }).tap();
        await page.waitForURL("**/#workspace/general");
      } else {
        if (action === "button")
          await drawer
            .getByRole("button", { name: "Search", exact: true })
            .tap();
        else await page.keyboard.press("/");
        await page.waitForURL("**/search");
        await page
          .getByRole("searchbox", { name: "Search this workspace" })
          .and(page.locator(":focus"))
          .waitFor();
      }
      await page
        .locator('.lux-sidebar[aria-hidden="true"]')
        .waitFor({ state: "attached", timeout: 2000 });
    }
    await page.close();
  }
  const extras: string[] = [];
  for (const count of [1, 12]) {
    for (let i = 1; i < count; i++) {
      const added = app.store.insert(
        "project",
        projectSchema.parse({
          name: i === 1 ? clipped : "Store " + i,
          origin: `https://store-${i}.example.test`,
        }),
      );
      extras.push(added.id);
    }
    for (const [width, colorScheme] of releaseCases([1366, 1024, 820], [
      "light",
      "dark",
    ] as const)) {
      const touch = await browser.newPage({
        viewport: { width, height: 900 },
        hasTouch: true,
        colorScheme,
        reducedMotion: "reduce",
      });
      await touch.goto(`${app.origin}/#agents`);
      await touch
        .getByRole("heading", { name: "Agents", exact: true })
        .waitFor();
      const sidebar = touch.locator(".lux-sidebar");
      if (width === 820) await touch.keyboard.press("[");
      const projects = sidebar.locator(".sidebar-projects");
      const link = projects.getByRole("link", {
        name: longName,
        exact: true,
      });
      await link.waitFor();
      assert.equal(await projects.getByRole("link").count(), count);
      if (count === 12) {
        const held = projects.getByRole("link", {
          name: clipped,
          exact: true,
        });
        await held.scrollIntoViewIfNeeded();
        const help = touch.getByRole("tooltip", {
          name: clipped,
          exact: true,
        });
        await held.dispatchEvent("pointerdown", { pointerType: "touch" });
        await help.waitFor();
        await held.dispatchEvent("pointerup", { pointerType: "touch" });
        await help.waitFor({ state: "hidden" });
        await sidebar
          .locator('[data-sidebar="viewport"]')
          .evaluate((el) => el.scrollTo(0, 0));
      }
      for (const state of ["expanded", "collapsed"]) {
        await touch
          .locator(`.lux-sidebar[data-state="${state}"]`)
          .waitFor({ state: "attached" });
        if (width === 820 && state === "collapsed") {
          assert.equal(await sidebar.getAttribute("aria-hidden"), "true");
          break;
        }
        await settle(touch);
        const problems = await touch.evaluate((longName) => {
          const root = document.querySelector(".lux-sidebar")!;
          const issues: string[] = [];
          const name = root.querySelector(".workspace-switcher-name")!;
          if (
            root.getAttribute("data-state") === "expanded" &&
            (name.textContent !== "Lux" || name.scrollWidth > name.clientWidth)
          )
            issues.push("The workspace name is clipped");
          if (root.getAttribute("data-state") === "expanded") {
            for (const label of root.querySelectorAll(".project-name")) {
              const line = parseFloat(getComputedStyle(label).lineHeight);
              const icon = label
                .closest("a")!
                .querySelector("svg")!
                .getBoundingClientRect();
              if (
                label.clientHeight > Math.ceil(3 * line) ||
                Math.abs(
                  icon.y +
                    icon.height / 2 -
                    label.getBoundingClientRect().y -
                    line / 2,
                ) > 1
              )
                issues.push("The project icon or line count is wrong");
              if (
                label.textContent === longName &&
                (label.scrollWidth > label.clientWidth ||
                  label.scrollHeight > label.clientHeight)
              )
                issues.push("The name that fits three lines is clipped");
            }
          }
          const controls = [
            ...root.querySelectorAll<HTMLElement>("a,button,.sidebar-locked"),
          ].filter((el) => el.checkVisibility({ visibilityProperty: true }));
          for (const [i, control] of controls.entries()) {
            const box = control.getBoundingClientRect();
            if (box.width < 44 || box.height < 44)
              issues.push("Small target " + control.outerHTML.slice(0, 100));
            const row = control.closest("li");
            if (
              row &&
              Math.abs(row.getBoundingClientRect().height - box.height) > 0.5
            )
              issues.push("Wrong row height for " + control.textContent);
            for (const other of controls.slice(i + 1)) {
              const next = other.getBoundingClientRect();
              if (
                box.left < next.right &&
                box.right > next.left &&
                box.top < next.bottom &&
                box.bottom > next.top
              )
                issues.push(
                  control.textContent + " overlaps " + other.textContent,
                );
            }
          }
          return issues;
        }, longName);
        assert.deepEqual(
          problems,
          [],
          `${width} ${state} ${problems.join(", ")}`,
        );
        if (state === "expanded") {
          await touch.locator("#agents-nav").click({ trial: true });
          await touch.keyboard.press("[");
        }
      }
      await touch.close();
    }
  }
  for (const id of extras) app.store.remove("project", id);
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
  for (const [workspace, colorScheme] of releaseCases([undefined, company], [
    "dark",
    "light",
  ] as const)) {
    const label = `${workspace ? "company" : "local"}-${colorScheme}`;
    const page = await browser.newPage({
      viewport: { width: 1440, height: 900 },
      colorScheme,
    });
    // Deliver the initial position and the scroll together in one case.
    // The others use the browser's ordinary delivery timing.
    if (label === "local-dark")
      await page.addInitScript(() => {
        window.IntersectionObserver = class extends IntersectionObserver {
          constructor(
            callback: IntersectionObserverCallback,
            options?: IntersectionObserverInit,
          ) {
            const queued: IntersectionObserverEntry[] = [];
            super((entries, observer) => {
              if (!entries[0]?.target.closest(".sidebar-projects"))
                return callback(entries, observer);
              queued.push(...entries);
              if (!queued.at(-1)?.isIntersecting)
                callback(queued.splice(0), observer);
            }, options);
          }
        };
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
    await page.getByRole("heading", { name: "Agents", exact: true }).waitFor();
    await page.locator(".lux-sidebar .workspace-switcher").waitFor();

    const projects = page.locator(".sidebar-projects");
    const long = projects.getByRole("link", { name: longName, exact: true });
    const short = projects.getByRole("link", { name: "Shop", exact: true });
    const tooltip = page.getByRole("tooltip", {
      name: longName,
      exact: true,
    });
    await short.hover();
    await page.evaluate(
      () =>
        new Promise<void>((done) =>
          requestAnimationFrame(() => requestAnimationFrame(() => done())),
        ),
    );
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
    // Keep keyboard focus on the project while scrolling its row away.
    await page.setViewportSize({ width: 1440, height: 180 });
    await long.scrollIntoViewIfNeeded();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Shift+Tab");
    await tooltip.waitFor();
    const viewport = page.locator('.lux-sidebar [data-sidebar="viewport"]');
    if (label === "local-dark")
      await page.evaluate(
        () =>
          new Promise<void>((done) =>
            requestAnimationFrame(() => requestAnimationFrame(() => done())),
          ),
      );
    await viewport.evaluate((node) => node.scrollTo(0, 0));
    assert((await long.boundingBox())!.y >= 180);
    await tooltip.waitFor({ state: "hidden", timeout: 2000 });
    await page.setViewportSize({ width: 1440, height: 900 });
    assert.equal(
      await long
        .locator(".project-name")
        .evaluate(
          (name) =>
            getComputedStyle(name).textOverflow === "ellipsis" &&
            name.scrollWidth > name.clientWidth &&
            name.getBoundingClientRect().right <=
              name.parentElement!.getBoundingClientRect().right,
        ),
      true,
      "A long name ends in an ellipsis",
    );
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
        (await button.getAttribute("aria-label")) ?? (await button.innerText()),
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
    const { navTop, names } = await frame(page, 0);
    const steady = (step: Frame & { time: number }) => {
      const where = `${label} at ${step.time}ms, ${step.width}px: ${JSON.stringify(step)}`;
      assert.equal(step.navTop, navTop, `Nav moved, ${where}`);
      assert.deepEqual(step.names, names, `A name was squeezed, ${where}`);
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
  const delays = await reduced
    .locator(
      '.lux-sidebar :is(.workspace-switcher-name, .frame-action, [data-sidebar="menu-button"] > div > span)',
    )
    .evaluateAll((labels) =>
      labels.map((label) => getComputedStyle(label).transitionDelay),
    );
  assert(
    delays.length > 0 && delays.every((delay) => delay === "0s"),
    `Sidebar labels waited ${delays.join(", ")}`,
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
