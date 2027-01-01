// Failures: the sidebar and the heading name different repositories; Back or
// Forward skips a choice; the empty side counts findings that the list leaves
// out; a choice can't be made or undone with the keyboard; a long name runs
// out of its place; an app that nobody named shows its whole address.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page } from "playwright";
import { releaseCases } from "../scripts/test-cases.mjs";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { checkRowEdges } from "./findings-page.ts";
import { createLux } from "./local-server.ts";
import { seedRunState } from "./run-fixture.ts";

const output = "test-results/repository-filter";
await mkdir(output, { recursive: true });
const directory = await mkdtemp(join(tmpdir(), "lux-repository-filter-"));
const LONG = "atlas/subscription-billing-service";
const APP = "staging.harbor.example";

/** A workspace with these repositories, and the titles of their findings. */
async function workspace(name: string, repositories: Record<string, string[]>) {
  const app = await createLux({
    directory: join(directory, name),
    worker: false,
    port: 0,
  });
  let minutes = 0;
  for (const [name, titles] of Object.entries(repositories)) {
    const project = app.store.insert(
      "project",
      projectSchema.parse({
        name,
        origin: name.startsWith("https:") ? name : `https://github.com/${name}`,
      }),
    );
    if (!titles.length) continue;
    const agent = app.store.insert(
      "agent",
      agentSchema.parse({ name, projectId: project.id }),
    );
    const run = await app.runner.startRun(agent.id);
    await seedRunState(app.store, run.id, "completed");
    for (const title of titles) {
      const finding = app.store.insert("finding", {
        runId: run.id,
        projectId: project.id,
        title,
        severity: "high",
        surface: "https://shop.example/checkout",
        status: "confirmed",
        impact: "Wrong result",
        suggestedFix: "",
        expected: "Correct result",
        actual: "Wrong result",
        steps: "Open the page",
        basis: "Saved data",
        verification: "Reproduced",
        evidenceIds: [],
        fingerprint: title,
      });
      const at = new Date(Date.now() - ++minutes * 420_000).toISOString();
      app.store.db
        .prepare(
          "UPDATE records SET data=json_set(data,'$.createdAt',?,'$.updatedAt',?) WHERE id=?",
        )
        .run(at, at, finding.id);
    }
  }
  return app;
}

const several = await workspace("several", {
  "atlas/storefront": ["Cart total ignores the discount", "Cart resets"],
  "atlas/api": ["Deleted keys still work", "Orders repeat", "Refunds vanish"],
  [LONG]: ["Renewal skips the trial period"],
  [`https://${APP}`]: ["Search drops the last word"],
});
const many = await workspace("many", {
  ...Object.fromEntries(
    Array.from({ length: 120 }, (_, i) => [`atlas/service-${i + 1}`, []]),
  ),
  "atlas/api": ["Deleted keys still work"],
});
const one = await workspace("one", { "atlas/api": ["Orders repeat"] });
const none = await workspace("none", {});

const browser = await chromium.launch();
const heading = (page: Page) => page.locator(".repository-filter-name");
const trigger = (page: Page) =>
  page.locator(".repository-filter button").first();
const options = (page: Page) => page.getByRole("option");
const clear = (page: Page) =>
  page.getByRole("button", { name: "Show all repositories", exact: true });
const settled = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((done) =>
        requestAnimationFrame(() => requestAnimationFrame(() => done())),
      ),
  );
const visit = async (
  url: string,
  width: number,
  colorScheme: "light" | "dark" = "dark",
) => {
  const page = await browser.newPage({
    viewport: { width, height: width === 390 ? 844 : 900 },
    colorScheme,
    reducedMotion: "reduce",
    hasTouch: width === 390,
  });
  page.setDefaultTimeout(15_000);
  await page.goto(url);
  return page;
};

try {
  const open: Record<string, number> = {
    "atlas/api": 3,
    "atlas/storefront": 2,
    [LONG]: 1,
    [APP]: 1,
  };
  for (const [width, scheme] of releaseCases([1440, 390], [
    "dark",
    "light",
  ] as const)) {
    const page = await visit(several.origin, width, scheme);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const at = `${width}-${scheme}`;
    const shot = async (name: string) => {
      await settled(page);
      await page.screenshot({ path: `${output}/${name}-${at}.png` });
    };
    /** Each place shows this choice, and only its findings. */
    const shows = async (picked: string[]) => {
      const count = (picked.length ? picked : Object.keys(open)).reduce(
        (sum, name) => sum + open[name]!,
        0,
      );
      const name =
        picked.length > 1
          ? `${picked.length} repositories`
          : (picked[0] ?? "All repositories");
      await heading(page)
        .and(page.getByText(name, { exact: true }))
        .waitFor();
      // Each row names its repository.
      await page.waitForFunction(
        ([count, picked]) => {
          const rows = [
            ...document.querySelectorAll<HTMLElement>(".finding-list-row"),
          ].map(
            (row) =>
              row.querySelector<HTMLElement>(".finding-list-repository")
                ?.innerText,
          );
          return (
            rows.length === count &&
            rows.every((name) => name && picked.includes(name))
          );
        },
        [count, picked.length ? picked : Object.keys(open)] as const,
      );
      assert.equal(await clear(page).count(), picked.length ? 1 : 0);
      if (width === 390) return;
      assert.deepEqual(
        (
          await page
            .locator(".sidebar-projects [aria-current] .project-name")
            .allInnerTexts()
        ).sort(),
        [...picked].sort(),
      );
      await page
        .locator(".finding-none")
        .getByText(`${count} unread ${count === 1 ? "finding" : "findings"}`)
        .waitFor();
    };

    await shows([]);
    await shot("all");
    const { edge } = await checkRowEdges(page);
    const title = await page
      .getByRole("heading", { name: "Findings", exact: true })
      .boundingBox();

    // By hand: one, then another, and back through each of them.
    await trigger(page).click();
    assert.deepEqual(
      await options(page)
        .allInnerTexts()
        .then((all) => all.map((text) => text.replace(/\s+/g, " ").trim())),
      [
        "All repositories 7 open",
        "atlas/api 3 open",
        "atlas/storefront 2 open",
        `${LONG} 1 open`,
        `${APP} 1 open`,
      ],
    );
    await shot("list");
    await options(page).filter({ hasText: "atlas/api" }).click();
    await shows(["atlas/api"]);
    await options(page).filter({ hasText: APP }).click();
    await shows(["atlas/api", APP]);
    assert.equal(await page.getByRole("option", { selected: true }).count(), 2);
    await shot("several-list");
    await page.keyboard.press("Escape");
    await options(page).first().waitFor({ state: "detached" });
    await shot("several");
    await page.goBack();
    await shows(["atlas/api"]);
    await shot("one");
    await page.goBack();
    await shows([]);
    await page.goForward();
    await page.goForward();
    await shows(["atlas/api", APP]);
    await page.reload();
    await shows(["atlas/api", APP]);
    assert.deepEqual(
      await page
        .getByRole("heading", { name: "Findings", exact: true })
        .evaluate((heading) => heading.getBoundingClientRect().x),
      title!.x,
    );
    await checkRowEdges(page, edge);
    await clear(page).click();
    await shows([]);
    assert(
      await trigger(page).evaluate(
        (button) => button === document.activeElement,
      ),
      "The focus stays beside the heading",
    );
    await page.goBack();
    await shows(["atlas/api", APP]);

    // With the keyboard alone.
    await clear(page).press("Enter");
    await shows([]);
    await page.keyboard.press("Enter");
    await page.locator('[placeholder="Search repositories"]:focus').waitFor();
    await page.keyboard.type("nothing like it");
    await page.getByText("No repositories found", { exact: true }).waitFor();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("BILLING");
    assert.equal(await options(page).count(), 2);
    await page.keyboard.press("Enter");
    await shows([LONG]);
    for (const key of ["ArrowDown", "ArrowDown"])
      await page.keyboard.press(key);
    await page.keyboard.press("Enter");
    await shows([]);
    for (const key of ["ArrowUp", "ArrowUp"]) await page.keyboard.press(key);
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("Backspace");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("End");
    await page.keyboard.press("Space");
    await shows([APP]);
    await page.keyboard.press("Home");
    await page.keyboard.press("Enter");
    await options(page).first().waitFor({ state: "detached" });
    await shows([]);

    // A long name ends cleanly, and its X stays in reach.
    await trigger(page).click();
    await options(page).filter({ hasText: LONG }).click();
    await page.keyboard.press("Escape");
    await options(page).first().waitFor({ state: "detached" });
    await shows([LONG]);
    await shot("long");
    const x = (await clear(page).boundingBox())!;
    if (width === 390) assert(x.width >= 40 && x.height >= 40);
    for (const narrow of width === 390 ? [390, 320] : [width]) {
      await page.setViewportSize({ width: narrow, height: 844 });
      assert.equal(
        await page.evaluate(
          () => document.documentElement.scrollWidth > innerWidth,
        ),
        false,
      );
    }
    if (width === 1440) {
      // The sidebar makes the same choice.
      const sidebar = page.locator(".sidebar-projects");
      await sidebar.getByRole("link", { name: APP, exact: true }).click();
      await shows([APP]);
      await sidebar
        .getByRole("link", { name: "atlas/storefront", exact: true })
        .click();
      await shows(["atlas/storefront"]);
      await page.goBack();
      await shows([APP]);

      // Reading one counts it here too. Clearing leaves it open.
      await page.locator(".finding-list-title a").click();
      await page.locator("[data-finding-title]").waitFor();
      await page.locator('.finding-list-row[data-read="true"]').waitFor();
      await clear(page).click();
      await page.waitForFunction(
        () => document.querySelectorAll(".finding-list-row").length === 7,
      );
      assert(await page.locator("[data-finding-title]").isVisible());
      await page.keyboard.press("Escape");
      await page
        .locator(".finding-none")
        .getByText("6 unread findings")
        .waitFor();
      assert.equal(await heading(page).innerText(), "All repositories");
      several.store.update(
        "finding",
        several.store
          .list("finding")
          .find(({ title }) => title.startsWith("Search"))!.id,
        { readBy: {} },
      );

      // Runs shows one project or all of them, never nothing.
      await trigger(page).click();
      await options(page).filter({ hasText: "atlas/api" }).click();
      await options(page).filter({ hasText: LONG }).click();
      await heading(page).getByText("2 repositories").waitFor();
      await page.keyboard.press("Escape");
      await page.locator("#runs-nav").click();
      await page.getByText("All projects", { exact: true }).first().waitFor();
    }
    assert.deepEqual(errors, []);
    await page.close();
    console.log(`several repositories, ${at}: passed`);
  }

  for (const width of [1440, 390]) {
    const page = await visit(many.origin, width);
    await trigger(page).click();
    assert.equal(await options(page).count(), 122);
    const panel = (await page.locator(".arc-popover").boundingBox())!;
    assert(panel.y + panel.height <= page.viewportSize()!.height);
    await page.screenshot({ path: `${output}/many-${width}.png` });
    await page.keyboard.press("End");
    await page.getByPlaceholder("Search repositories").fill("service-77");
    await options(page).filter({ hasText: "service-77" }).click();
    await page.getByText("No findings match these filters.").waitFor();
    assert.equal(await heading(page).innerText(), "atlas/service-77");
    await page.close();

    // Nothing to choose, until the sidebar or a link chose it.
    const single = await visit(one.origin, width);
    await single.locator(".finding-list-title a").waitFor();
    assert.equal(await trigger(single).count(), 0);
    const { id } = one.store.list("project")[0]!;
    await single.goto(
      `${one.origin}/#findings?projectId=${id}&snooze=active&feedStatus=needs_review`,
    );
    await heading(single).getByText("atlas/api", { exact: true }).waitFor();
    await clear(single).click();
    await trigger(single).waitFor({ state: "detached" });
    await single.close();

    const empty = await visit(none.origin, width);
    await empty.locator('[data-inbox-ready="true"]').waitFor();
    assert.equal(await trigger(empty).count(), 0);
    await empty.screenshot({ path: `${output}/none-${width}.png` });
    await empty.close();
  }
  console.log("many, one and no repositories: passed");
} finally {
  await browser.close();
  await Promise.all([several, many, one, none].map((app) => app.close()));
  await rm(directory, { recursive: true, force: true });
}
