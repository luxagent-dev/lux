// Failure cases: an open menu leaves the screen when the page under it grows
// or shrinks; Enter straight after typing in the command box opens a result of
// older words; Back forgets the scroll position once the finding was reloaded;
// the sidebar's count waits for the next refresh after a change in the list; a
// view-only member is offered team, workflow or saved view changes the server
// refuses.
// Built dashboard, real handlers and PostgreSQL; only sign-in is synthetic.
// Evidence: test-results/enterprise/finding-list-changes-browser.
import "./clerk-accounts.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Locator, Page } from "playwright";
import { enterpriseBrowser } from "./enterprise-browser.ts";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import {
  openFindingsMenu,
  openFindingsSubmenu,
  pickInFindingsMenu,
  pickInRowMenu,
} from "./findings-page.ts";

const f = await enterpriseFixture("finding-list-changes");
const suffix = randomUUID().slice(0, 8);
const owner = `user_owner_${suffix}`;
const viewer = `user_viewer_${suffix}`;
const company = (
  await f.call(owner, "/workspaces", "POST", { name: "Northwind" })
).data.owner as string;
const invitation = await f.call(
  owner,
  "/workspace/invitations",
  "POST",
  { email: `${viewer}@example.test`, role: "viewer" },
  company,
);
const joined = await f.call(viewer, "/workspace/invitations/accept", "POST", {
  token: invitation.data.token,
});
assert.equal(joined.status, 200);

const count = 45;
async function seed(workspace: string | undefined) {
  const call = async (path: string, body: unknown, method = "POST") => {
    const result = await f.call(owner, path, method, body, workspace);
    assert(result.status < 300, JSON.stringify(result.data));
    return result.data;
  };
  const project = await call("/projects", {
    name: "Shop",
    origin: "https://shop.example.test",
  });
  const agent = await call("/agents", {
    projectId: project.id,
    name: "Shop tests",
  });
  const put = (kind: string, record: { id: string }) =>
    f.pool.query(
      "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4)",
      [workspace || `clerk:${owner}`, kind, record.id, JSON.stringify(record)],
    );
  const at = (minutes: number) =>
    new Date(Date.now() - minutes * 60_000).toISOString();
  const run = {
    id: randomUUID(),
    agentId: agent.id,
    projectId: project.id,
    state: "completed",
    phase: "done",
    createdAt: at(90),
    updatedAt: at(90),
    completedAt: at(89),
    snapshot: { agent, project },
  };
  await put("run", run);
  const ids: string[] = [];
  for (let index = 0; index < count; index++) {
    const id = randomUUID();
    ids.push(id);
    await put("finding", {
      id,
      projectId: project.id,
      runId: run.id,
      title: `Finding ${index + 1}`,
      surface: `https://shop.example.test/page-${index + 1}`,
      severity: "high",
      status: "confirmed",
      expected: "The order is placed.",
      actual: "The order is rejected.",
      impact: "Customers cannot pay.",
      steps: "Open checkout and pay.",
      basis: "Checkout offers to pay.",
      suggestedFix: "Keep the saved total.",
      evidenceIds: [],
      fingerprint: id,
      // Everyone here has read all but the first two.
      ...(index < 2 ? {} : { readBy: { [owner]: at(1), [viewer]: at(1) } }),
      createdAt: at(index + 1),
      updatedAt: at(index + 1),
    } as { id: string });
  }
  return ids;
}
const personal = await seed(undefined);
const shared = await seed(company);
// Saved while the viewer still had a role that could.
await f.pool.query(
  "INSERT INTO lux_finding_views(owner,user_id,id,name,query) VALUES($1,$2,$3,'Checkout','{}')",
  [company, viewer, randomUUID()],
);
const app = await enterpriseBrowser(f, "finding-list-changes");

// Every check runs, so one fault does not hide the next.
const failures: string[] = [];
const check = async (name: string, run: () => Promise<void>) => {
  try {
    await run();
    console.log(`ok   ${name}`);
  } catch (cause) {
    failures.push(name);
    console.log(
      `FAIL ${name}: ${String((cause as Error).stack).slice(0, 900)}`,
    );
  }
};
const list = async (page: Page) => {
  await page.goto(new URL("#agents", page.url()).toString());
  await page.goto(new URL("#findings", page.url()).toString());
  await page.waitForFunction(
    (n) =>
      document.querySelectorAll(".finding-list-row[data-finding-id]").length ===
      n,
    count,
  );
};
const onScreen = async (page: Page, popup: Locator, name: string) => {
  // Past the time a menu needs to follow its button.
  await page.waitForTimeout(300);
  const box = await popup.boundingBox();
  const screen = page.viewportSize()!;
  assert(
    box &&
      box.y >= 0 &&
      box.x >= 0 &&
      box.y + box.height <= screen.height + 1 &&
      box.x + box.width <= screen.width + 1,
    `${name} is at ${JSON.stringify(box)}`,
  );
};
/** Opens a menu, then makes the page much taller and much shorter. */
const staysOnScreen = async (
  page: Page,
  name: string,
  open: () => Promise<void>,
  role: "menu" | "listbox" = "menu",
) => {
  await open();
  const popup = page.getByRole(role).first();
  await popup.waitFor();
  await onScreen(page, popup, `${name}, just opened,`);
  for (const height of ["4000px", "0px"]) {
    await page.evaluate((height) => {
      const id = "page-height";
      const spacer =
        document.getElementById(id) ??
        document
          .querySelector(".app-main")!
          .appendChild(Object.assign(document.createElement("div"), { id }));
      spacer.style.height = height;
    }, height);
    await onScreen(page, popup, `${name}, page changed by ${height},`);
  }
  await page.keyboard.press("Escape");
  await popup.waitFor({ state: "detached" });
};

try {
  for (const [label, user, workspace, ids] of [
    ["personal", owner, "", personal],
    ["company", owner, company, shared],
  ] as const)
    for (const width of [1440, 390]) {
      const { page, context } = await app.page(
        user,
        workspace,
        width,
        workspace ? "light" : "dark",
      );
      page.setDefaultTimeout(10_000);
      const at = `${label} ${width}`;
      const row = (index: number) =>
        page.locator(`.finding-list-row[data-finding-id="${ids[index]}"]`);

      await check(
        `${at}: the filter menu stays while its list shrinks`,
        async () => {
          await list(page);
          const menu = await openFindingsMenu(page);
          await menu
            .getByRole("menuitemcheckbox", { name: "Unread only" })
            .click();
          await page.waitForFunction(
            () => document.querySelectorAll(".finding-list-row").length === 2,
          );
          await onScreen(page, menu, "The filter menu");
          await page.screenshot({
            path: `${app.output}/${label}-${width}-menu.png`,
          });
          await menu
            .getByRole("menuitemcheckbox", { name: "Unread only" })
            .click();
          await page.waitForFunction(
            (n) => document.querySelectorAll(".finding-list-row").length === n,
            count,
          );
          await onScreen(page, menu, "The filter menu, list back,");
          await page.keyboard.press("Escape");
          await menu.waitFor({ state: "detached" });
        },
      );

      if (width === 1440) {
        for (const surface of [
          "workspace menu",
          "preferences submenu",
          "project select",
        ])
          await check(
            `${at}: the ${surface} stays when a scrolled page gets shorter`,
            async () => {
              await list(page);
              const select = surface === "project select";
              if (select) {
                await pickInFindingsMenu(page, "More filters");
                await page
                  .getByRole("combobox", { name: "Filter by project" })
                  .waitFor();
              }
              const top = await page.evaluate(() => {
                const spacer = document
                  .querySelector(".app-main")!
                  .appendChild(document.createElement("div"));
                spacer.id = "extra-rows";
                spacer.style.height = "3000px";
                window.scrollTo(0, 900);
                return window.scrollY;
              });
              assert(top > 0, "The page scrolled");
              let item: Locator;
              if (select) {
                await page
                  .getByRole("combobox", { name: "Filter by project" })
                  .click();
                item = page.getByRole("option", { name: "Shop", exact: true });
              } else {
                await page.locator(".lux-sidebar .workspace-switcher").click();
                item = page
                  .locator(
                    ".workspace-switcher-menu[data-open] [role=menuitem]",
                  )
                  .first();
                if (surface === "preferences submenu") {
                  await page
                    .getByRole("menuitem", { name: "Preferences" })
                    .press("ArrowRight");
                  item = page.getByRole("menuitemradio", {
                    name: "System",
                    exact: true,
                  });
                }
              }
              await item.waitFor();
              await onScreen(page, item, surface);
              const moved = await item.evaluate((row) => {
                const before = row.getBoundingClientRect();
                // Hit-test before the menu has a frame to reposition itself.
                const scroll = window.scrollY;
                document.getElementById("extra-rows")!.remove();
                const hit = document.elementFromPoint(
                  before.x + before.width / 2,
                  before.y + before.height / 2,
                );
                return {
                  scroll,
                  by: row.getBoundingClientRect().top - before.top,
                  scrolled: window.scrollY,
                  landed: row.contains(hit),
                };
              });
              await page.keyboard.press("Escape");
              if (surface !== "workspace menu")
                await page.keyboard.press("Escape");
              assert(moved.scroll > 0, "The page was still scrolled");
              assert.equal(moved.scrolled, 0);
              assert(
                Math.abs(moved.by) <= 1,
                `The ${surface} moved by ${moved.by}px`,
              );
              assert(moved.landed, "The click still lands on the same item");
            },
          );
      }
      await check(`${at}: every menu stays when the page changes`, async () => {
        await list(page);
        await staysOnScreen(page, "Filter", async () => {
          await openFindingsMenu(page);
        });
        await staysOnScreen(page, "Severity", async () => {
          await openFindingsMenu(page);
          await openFindingsSubmenu(page, /^Severity/);
          await page.getByRole("menuitemradio", { name: "High" }).waitFor();
        }).catch(async (cause) => {
          // Escape closes a menu inside a menu first.
          if (!/detached/.test(String(cause))) throw cause;
          await page.keyboard.press("Escape");
          await page.getByRole("menu").first().waitFor({ state: "detached" });
        });
        const top = width === 390 ? ".mobile-topbar" : ".lux-sidebar";
        await staysOnScreen(page, "Workspace", () =>
          page.locator(`${top} .workspace-switcher`).click(),
        );
        await staysOnScreen(page, "New run", () =>
          page
            .locator(top)
            .getByRole("button", { name: "Run an agent", exact: true })
            .click(),
        );
        if (width === 1440)
          await staysOnScreen(page, "Row", async () => {
            await row(0).hover();
            await row(0)
              .getByRole("button", { name: /^Actions for/ })
              .click();
          });
        await page.goto(new URL(`#finding/${ids[5]}`, page.url()).toString());
        await staysOnScreen(page, "More actions", () =>
          page
            .getByRole("button", { name: "More actions", exact: true })
            .click(),
        );
        await staysOnScreen(
          page,
          "State",
          () =>
            page.getByRole("combobox", { name: "State", exact: true }).click(),
          "listbox",
        );
      });

      if (width === 1440) {
        await check(`${at}: Enter opens what was typed`, async () => {
          await list(page);
          await page.keyboard.press("ControlOrMeta+k");
          const box = page.getByRole("combobox", { name: /^Search findings/ });
          await box.waitFor();
          await page
            .getByRole("option", { name: "Finding 1", exact: true })
            .waitFor();
          // The new results are still on their way when Enter is pressed.
          let release = () => {};
          const held = new Promise<void>((resolve) => (release = resolve));
          await page.route("**/api/findings/search", async (route) => {
            if (route.request().postData()?.includes('"search":"runs"'))
              await held;
            await route.fallback();
          });
          await page.keyboard.type("runs");
          await page.keyboard.press("Enter");
          await page.waitForURL(/#runs$/, { timeout: 5000 }).finally(release);
        });

        await check(`${at}: the sidebar counts at once`, async () => {
          await list(page);
          const counts = (unread: number) =>
            page.waitForFunction(
              (text) =>
                document.querySelector("#findings-nav")?.textContent === text,
              `Findings${unread}`,
              { timeout: 5000 },
            );
          await counts(2);
          await pickInRowMenu(page, row(0), "Manage…");
          const dialog = page.getByRole("dialog");
          await dialog
            .getByRole("combobox", { name: "State", exact: true })
            .click();
          await page
            .getByRole("option", { name: /progress/i })
            .waitFor()
            .catch(() => undefined);
          await page.keyboard.press("Escape");
          await dialog.getByRole("combobox", { name: /^Snooze/ }).click();
          await page.getByRole("option").nth(1).click();
          await dialog
            .getByRole("button", { name: "Save changes", exact: true })
            .click();
          await counts(1);
        });
        // Put it back for the checks that count rows.
        await f.pool.query(
          "UPDATE lux_records SET data=data-'snoozedUntil' WHERE kind='finding' AND id=$1",
          [ids[0]],
        );
      }

      await check(`${at}: Back keeps the place after a reload`, async () => {
        await page.goto("about:blank");
        await page.goBack();
        await list(page);
        await row(40).scrollIntoViewIfNeeded();
        await page.waitForTimeout(200);
        // Beside a finding the list scrolls on its own.
        const scroller = width === 1440 ? ".finding-inbox-list" : "html";
        const top = await page
          .locator(scroller)
          .evaluate((element) => element.scrollTop);
        assert(top > 200, `The list was scrolled to ${top}`);
        await row(40).getByRole("link").click();
        await page
          .getByRole("heading", { name: "Finding 41", level: 1 })
          .waitFor();
        await page.reload();
        await page
          .getByRole("heading", { name: "Finding 41", level: 1 })
          .waitFor();
        await page.waitForLoadState("networkidle");
        await page.goBack();
        await row(40).waitFor();
        await page.waitForFunction(
          ([scroller, top]) =>
            Math.abs(document.querySelector(scroller)!.scrollTop - top) <= 1,
          [scroller, top] as const,
          { timeout: 5000 },
        );
      });
      await context.close();
    }

  for (const width of [1440, 390]) {
    const { page, context } = await app.page(viewer, company, width, "dark");
    page.setDefaultTimeout(10_000);
    await check(`viewer ${width}: no change the role cannot make`, async () => {
      await list(page);
      await pickInFindingsMenu(page, "Queue settings");
      const settings = page.getByRole("dialog");
      await settings.getByText("Workspace owner", { exact: true }).waitFor();
      const offered = async () =>
        (await settings.getByRole("button").allInnerTexts()).filter((name) =>
          name.trim(),
        );
      assert.deepEqual(await offered(), ["Team", "Workflow", "Done"]);
      assert.equal(await settings.getByRole("textbox").count(), 0);
      await page.screenshot({ path: `${app.output}/viewer-${width}-team.png` });
      await settings.getByRole("button", { name: "Workflow" }).click();
      await settings.getByRole("heading", { name: "Queue states" }).waitFor();
      assert.deepEqual(await offered(), ["Team", "Workflow", "Done"]);
      for (const field of await settings.getByRole("textbox").all())
        assert(await field.isDisabled());
      await settings.getByRole("button", { name: "Done" }).click();
      await pickInFindingsMenu(page, "Saved views");
      const views = page.getByRole("dialog");
      await views.getByText("Checkout", { exact: true }).waitFor();
      for (const name of [/^Rename/, /^Delete/])
        assert.equal(await views.getByRole("button", { name }).count(), 0);
    });
    await context.close();
  }
  assert.deepEqual(failures, []);
} finally {
  await app.close();
  await f.close();
}
