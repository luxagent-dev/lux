// Failure cases: opening a finding on a wide screen moves the list or loses its
// filters, page or scroll position, also after a reload; Back walks through
// every finding that was open; the first finding is marked read before anyone
// opens it; the arrow keys, Enter or Escape stop working; a project in the
// sidebar does not filter the list; a missing screenshot or fix is left out
// without a word; a feature that is not built can be focused or pressed; a
// member who may only read is offered changes the server refuses; a personal
// workspace shows company words; a phone loses the list or its actions; the
// three headers stop lining up; an empty list leaves the finding side blank.
// Built dashboard, real handlers and PostgreSQL; only sign-in is synthetic.
// Evidence: test-results/enterprise/findings-workspace-browser.
import "./clerk-accounts.ts";
import {
  checkRowEdges,
  openFindingsMenu,
  openFindingsSubmenu,
} from "./findings-page.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Page } from "playwright";
import { enterpriseBrowser } from "./enterprise-browser.ts";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { releaseShare } from "../scripts/test-cases.mjs";

const f = await enterpriseFixture("findings-workspace");
const suffix = randomUUID().slice(0, 8);
const owner = `user_owner_${suffix}`;
const operator = `user_operator_${suffix}`;
const viewer = `user_viewer_${suffix}`;
const company = (
  await f.call(owner, "/workspaces", "POST", { name: "Northwind" })
).data.owner as string;
for (const [user, role] of [
  [operator, "operator"],
  [viewer, "viewer"],
] as const) {
  const invitation = await f.call(
    owner,
    "/workspace/invitations",
    "POST",
    { email: `${user}@example.test`, role },
    company,
  );
  const joined = await f.call(user, "/workspace/invitations/accept", "POST", {
    token: invitation.data.token,
  });
  assert.equal(joined.status, 200);
}

const count = 60;
type Saved = { ids: string[]; titles: string[]; projects: string[] };
async function seed(workspace: string | undefined): Promise<Saved> {
  const call = async (path: string, body: unknown) => {
    const result = await f.call(owner, path, "POST", body, workspace);
    assert.equal(result.status, 201, JSON.stringify(result.data));
    return result.data;
  };
  const projects = [
    await call("/projects", {
      name: "Shop",
      origin: "https://shop.example.test",
    }),
    await call("/projects", {
      name: "Help center",
      origin: "https://help.example.test",
    }),
  ];
  const put = (kind: string, record: { id: string }) =>
    f.pool.query(
      "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4)",
      [workspace || `clerk:${owner}`, kind, record.id, JSON.stringify(record)],
    );
  const runs = [];
  for (const project of projects) {
    const agent = await call("/agents", {
      projectId: project.id,
      name: `${project.name} tests`,
    });
    const at = new Date(Date.now() - 3600_000).toISOString();
    const run = {
      id: randomUUID(),
      agentId: agent.id,
      projectId: project.id,
      state: "completed",
      phase: "done",
      createdAt: at,
      updatedAt: at,
      completedAt: at,
      snapshot: { agent, project },
    };
    await put("run", run);
    runs.push(run);
  }
  const ids: string[] = [];
  const titles: string[] = [];
  for (let index = 0; index < count; index++) {
    // Every tenth finding belongs to the second project.
    const place = index % 10 === 9 ? 1 : 0;
    const at = new Date(Date.now() - (index + 1) * 60_000).toISOString();
    const finding = {
      id: randomUUID(),
      projectId: projects[place].id,
      runId: runs[place]!.id,
      title: `Finding ${String(index + 1).padStart(2, "0")}`,
      surface: `${projects[place].origin}/page-${index + 1}`,
      severity: index % 2 ? "medium" : "high",
      status: "confirmed",
      expected: "The order is placed.",
      actual: "The order is rejected.",
      impact: "Customers cannot pay.",
      steps: "Open checkout and pay.",
      basis: "Checkout offers to pay.",
      suggestedFix: index ? "Keep the saved total." : "",
      evidenceIds: [],
      tags: index === 4 ? ["checkout", "delivery", "mobile"] : [],
      fingerprint: `workspace-${index}`,
      createdAt: at,
      updatedAt: at,
    };
    await put("finding", finding);
    ids.push(finding.id);
    titles.push(finding.title);
  }
  return { ids, titles, projects: projects.map((project) => project.id) };
}
const personal = await seed(undefined);
const shared = await seed(company);
const app = await enterpriseBrowser(f, "findings-workspace");

const row = (page: Page, id: string) =>
  page.locator(`.finding-list-row[data-finding-id="${id}"]`);
const heading = (page: Page, name: string) =>
  page.locator(".finding-page").getByRole("heading", { name, level: 1 });
// On a wide screen the list scrolls beside the finding, on its own.
const scrolled = (page: Page) =>
  page.locator(".finding-inbox-list").evaluate((list) => list.scrollTop);
const rows = (page: Page, count: number) =>
  page.waitForFunction(
    (expected) =>
      document.querySelectorAll(".finding-list-row").length === expected,
    count,
  );
const place = (page: Page) => page.locator(".finding-place").innerText();
const focusedRow = (page: Page) =>
  page.evaluate(
    () =>
      document.activeElement?.closest<HTMLElement>(".finding-list-row")?.dataset
        .findingId,
  );
const reads = async (workspace: string, id: string, user: string) =>
  (
    await f.pool.query(
      "SELECT data->'readBy'->$3 AS at FROM lux_records WHERE owner=$1 AND kind='finding' AND id=$2",
      [workspace, id, user],
    )
  ).rows[0]?.at ?? undefined;
/** Nothing is advertised before Lux can do it. */
const comingSoon = (page: Page) => page.getByText("Coming soon").count();

try {
  for (const [label, user, workspace, data] of [
    ["personal", owner, "", personal],
    ["operator", operator, company, shared],
  ] as const) {
    const scheme = label === "personal" ? "dark" : "light";
    const records = workspace || `clerk:${owner}`;
    const { page, context } = await app.page(user, workspace, 1440, scheme);
    page.setDefaultTimeout(10_000);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(new URL("#findings", page.url()).toString());
    // The list opens without waiting for the names of the other queues.
    const queues = "**/api/findings/workspaces";
    let release = () => {};
    const listed = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(queues, async (route) => {
      await listed;
      await route.fallback();
    });
    await page.reload();
    await rows(page, 50);
    const names = page.waitForResponse(queues);
    release();
    await names;
    await page.unroute(queues);
    // Nothing opens, or becomes read, by itself.
    await rows(page, 50);
    await page.waitForLoadState("networkidle");
    assert.equal(await page.locator(".finding-page").count(), 0);
    assert.equal(
      await row(page, data.ids[0]!).getAttribute("data-read"),
      "false",
    );
    assert.equal(await reads(records, data.ids[0]!, user), undefined);
    assert.equal(await comingSoon(page), 0);
    assert.equal(
      await page.locator(".lux-sidebar .workspace-switcher").innerText(),
      workspace ? "Northwind" : "Personal",
    );
    assert.equal(await page.locator("#home-nav").count(), 0, "No Home page");
    const { edge } = await checkRowEdges(page);
    // D3a: the inbox has its own presentation, without changing row navigation.
    const list = page.locator(".finding-inbox ul.finding-list");
    const marks = list.locator("[data-finding-status]");
    assert.equal(await marks.count(), 50);
    assert.equal(await list.locator(".severity-grid").count(), 50);
    const firstMark = marks.first();
    const stateName = await firstMark.getAttribute("aria-label");
    assert(stateName);
    const beforeStatus = page.url();
    await firstMark.hover();
    await page.getByRole("tooltip", { name: stateName, exact: true }).waitFor();
    await firstMark.click();
    assert.equal(
      page.url(),
      beforeStatus,
      "Reading the status does not open a finding",
    );
    await page.mouse.move(0, 0);
    await list.getByRole("link").first().focus();
    await page.keyboard.press("Tab");
    assert(await firstMark.evaluate((mark) => document.activeElement === mark));
    await page.getByRole("tooltip", { name: stateName, exact: true }).waitFor();
    assert.equal(page.url(), beforeStatus);
    await page.keyboard.press("Tab");

    // The sidebar's top row and the page header share one center.
    const middles = await page.evaluate(() =>
      [".lux-sidebar .workspace-switcher", ".finding-inbox .page-top"].map(
        (selector) => {
          const box = document.querySelector(selector)!.getBoundingClientRect();
          return box.top + box.height / 2;
        },
      ),
    );
    assert(Math.abs(middles[0]! - middles[1]!) <= 1, "Header centers");

    // Filters, order, scroll position and the row survive opening and Back.
    await openFindingsMenu(page);
    await openFindingsSubmenu(page, /^Severity/);
    await page
      .getByRole("menuitemradio", { name: "High", exact: true })
      .click();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    // Newest first: the usual order follows the last change, and reading a
    // finding counts as one.
    await openFindingsMenu(page);
    await openFindingsSubmenu(page, /^Sort/);
    // The same 30 rows are shown before it, so wait for the answer itself.
    await Promise.all([
      page.waitForResponse(
        (response) =>
          response.url().endsWith("/api/findings/search") &&
          response.request().postDataJSON().sort === "newest",
      ),
      page
        .getByRole("menuitemradio", { name: "Newest first", exact: true })
        .click(),
    ]);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await rows(page, 30);
    assert.deepEqual((await app.audit(page, `${label}-list`)).findings, []);
    const listAddress = page.url();
    const target = data.ids[56]!;
    await row(page, target).scrollIntoViewIfNeeded();
    const top = await scrolled(page);
    assert(top > 0, "The list was scrolled");
    const order = await page.locator(".finding-list-title a").allInnerTexts();
    const at = order.indexOf(data.titles[56]!);
    await Promise.all([
      page.waitForResponse(
        (response) => response.url().endsWith("/read") && response.ok(),
      ),
      row(page, target).getByRole("link").click(),
    ]);
    await heading(page, data.titles[56]!).waitFor();
    await rows(page, 30);
    assert.equal(await scrolled(page), top, "The list stays where it was");
    assert.equal(
      await page.evaluate(() => window.scrollY),
      0,
      "A finding opens at its top",
    );
    assert.equal(await page.title(), `${data.titles[56]} · Lux`);
    const report = page.locator(".finding-page");
    assert.equal(await report.locator(".severity-grid [data-on]").count(), 3);
    assert.equal(
      await report.locator(".finding-status .finding-workflow-mark").count(),
      1,
    );
    assert.equal(await place(page), `${at + 1} of 30`);
    // A row under the pointer shows its menu instead of its age.
    await page.mouse.move(0, 0);
    assert.deepEqual((await app.audit(page, `${label}-finding`)).findings, []);
    await page.goBack();
    await page.waitForURL(listAddress);
    await rows(page, 30);
    await page.waitForFunction(
      (expected) =>
        Math.abs(
          document.querySelector(".finding-inbox-list")!.scrollTop - expected,
        ) <= 1,
      top,
    );
    assert.equal(await focusedRow(page), target);
    assert.equal(await row(page, target).getAttribute("data-read"), "true");
    await checkRowEdges(page, edge);

    // The address opens the same finding, also after a reload.
    await row(page, target).getByRole("link").click();
    await heading(page, data.titles[56]!).waitFor();
    const address = page.url();
    await page.reload();
    await heading(page, data.titles[56]!).waitFor();
    assert.equal(await place(page), `${at + 1} of 30`);
    const shared = await context.newPage();
    await shared.goto(address);
    await heading(shared, data.titles[56]!).waitFor();
    // It is past the first page of the list, so there is no place to show.
    await rows(shared, 50);
    assert.equal(await shared.locator(".finding-steps").count(), 0);
    await shared.goto(new URL(`#finding/${data.ids[20]}`, address).href);
    await row(shared, data.ids[20]!).locator('[aria-current="true"]').waitFor();
    assert.match(await place(shared), / of 60$/);
    // A finding that is not there says so in one place, at the top.
    await shared.goto("about:blank");
    await shared.goto(new URL(`/#finding/${randomUUID()}`, address).href);
    const missing = shared.locator(".arc-empty");
    await missing.getByText("Finding not found", { exact: true }).waitFor();
    assert((await missing.boundingBox())!.height < 320, "It is not stretched");
    await shared.close();

    // Next and previous follow the list. Back is still the list.
    await page
      .getByRole("button", { name: "Next finding", exact: true })
      .click();
    await heading(page, order[at + 1]!).waitFor();
    assert.equal(await place(page), `${at + 2} of 30`);
    const previous = page.getByRole("button", {
      name: "Previous finding",
      exact: true,
    });
    await previous.click();
    await heading(page, order[at]!).waitFor();
    await previous.click();
    await heading(page, order[at - 1]!).waitFor();
    await page.goBack();
    await page.waitForURL(listAddress);
    await rows(page, 30);
    await page.waitForFunction(
      (title) => document.activeElement?.textContent === title,
      order[at - 1],
    );

    // J, K and the arrows move over the rows, Enter opens, Escape returns.
    const before = await page.locator(".finding-list-title a").allInnerTexts();
    const start = before.indexOf(order[at - 1]!);
    await page.keyboard.press("j");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("k");
    assert.equal(
      await page.evaluate(() => document.activeElement?.textContent),
      before[start + 1],
    );
    await page.keyboard.press("Enter");
    await heading(page, before[start + 1]!).waitFor();
    await page.keyboard.press("Escape");
    await page.waitForURL(listAddress);
    await page.waitForFunction(
      (title) => document.activeElement?.textContent === title,
      before[start + 1],
    );

    // A new tab leaves the list as it is.
    const link = page.locator(".finding-list-title a").first();
    const opened = new URL((await link.getAttribute("href"))!, page.url()).href;
    const [tab] = await Promise.all([
      context.waitForEvent("page"),
      link.click({ modifiers: ["ControlOrMeta"] }),
    ]);
    await tab.waitForURL((url) => url.href === opened);
    await tab.locator(".finding-page h1").waitFor();
    await tab.close();
    assert.equal(page.url(), listAddress);
    assert.equal(await page.locator(".finding-page").count(), 0);

    // A project in the sidebar opens its findings; Findings opens them all.
    await page.locator(".sidebar-projects").getByText("Help center").click();
    await rows(page, 6);
    assert.equal(
      await page.locator('.sidebar-projects [aria-current="page"]').innerText(),
      "Help center",
    );
    assert.match(page.url(), new RegExp(data.projects[1]!));
    await page.reload();
    await rows(page, 6);
    // A folded Projects group stays folded.
    const fold = page.getByRole("button", { name: "Projects", exact: true });
    await fold.click();
    await page.reload();
    await rows(page, 6);
    assert.equal(await fold.getAttribute("aria-expanded"), "false");
    assert.equal(
      await page.locator(".sidebar-projects").getByText("Help center").count(),
      0,
    );
    await fold.click();
    await page.locator("#findings-nav").click();
    await rows(page, 50);

    // Stepping past the end of a page opens the first finding of the next.
    await page.locator(".finding-list-title a").last().click();
    await page.waitForFunction(
      () =>
        document.querySelector(".finding-place")?.textContent === "50 of 60",
    );
    await page
      .getByRole("button", { name: "Next finding", exact: true })
      .click();
    await page.waitForFunction(
      () =>
        document.querySelector(".finding-place")?.textContent === "51 of 60",
    );
    // The list goes along to the page that finding is on.
    await page.keyboard.press("Escape");
    await rows(page, 10);

    // Leaving Findings forgets its filters.
    await page.goto(listAddress);
    await rows(page, 30);
    await page.locator("#agents-nav").click();
    await page.locator("#findings-nav").click();
    await rows(page, 50);
    assert.deepEqual(errors, []);
    await context.close();

    // Phone: one screen at a time, and the same place on the way back.
    for (const width of releaseShare([390], workspace ? 1 : 0)) {
      const phone = await app.page(user, workspace, width, scheme);
      phone.page.setDefaultTimeout(10_000);
      await phone.page.goto(new URL("#findings", phone.page.url()).toString());
      await row(phone.page, data.ids[0]!).waitFor();
      assert.equal(await comingSoon(phone.page), 0);
      await phone.page.goto(
        new URL("#findings?search=Finding+1", phone.page.url()).toString(),
      );
      await rows(phone.page, 10);
      await checkRowEdges(phone.page);
      assert((await phone.page.locator(".finding-workflow-mark").count()) > 0);
      assert(
        await phone.page
          .locator(".finding-workflow-touch-label")
          .first()
          .isVisible(),
      );
      assert(
        await phone.page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
        "The touch status label must not cause horizontal overflow",
      );

      assert.deepEqual(
        (await app.audit(phone.page, `${label}-phone-list`)).findings,
        [],
      );
      await row(phone.page, data.ids[17]!).getByRole("link").tap();
      await heading(phone.page, data.titles[17]!).waitFor();
      assert.equal(await phone.page.locator(".finding-list-row").count(), 0);
      assert(
        await phone.page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      );
      await phone.page
        .getByRole("combobox", { name: "State", exact: true })
        .waitFor();
      assert.deepEqual(
        (await app.audit(phone.page, `${label}-phone-finding`)).findings,
        [],
      );
      await phone.page.reload();
      await phone.page
        .getByRole("navigation", { name: "Breadcrumb" })
        .getByRole("link", { name: "Findings", exact: true })
        .tap();
      await rows(phone.page, 10);
      // With no list beside it, J and K step from finding to finding.
      await row(phone.page, data.ids[17]!).getByRole("link").tap();
      await heading(phone.page, data.titles[17]!).waitFor();
      const from = await place(phone.page);
      await phone.page.keyboard.press("j");
      await phone.page.waitForFunction(
        (from) =>
          ![from, undefined].includes(
            document.querySelector(".finding-place")?.textContent ?? undefined,
          ),
        from,
      );
      await phone.page.keyboard.press("k");
      await heading(phone.page, data.titles[17]!).waitFor();
      await phone.page.goBack();
      await rows(phone.page, 10);
      await phone.page
        .getByRole("button", { name: "Clear search: Finding 1", exact: true })
        .waitFor();
      await phone.page.goto(new URL("#agents", phone.page.url()).toString());
      // The search still applies, so the list may already say that no agent
      // matches it.
      await phone.page
        .getByRole("heading", { name: "Agents", exact: true })
        .waitFor();
      assert.equal(await comingSoon(phone.page), 0);
      await phone.context.close();
    }
  }

  // A member who may only read sees everything and is offered no change.
  await f.pool.query(
    "UPDATE lux_records SET data=data||jsonb_build_object('fixRequest',$3::jsonb) WHERE owner=$1 AND kind='finding' AND id=$2",
    [
      company,
      shared.ids[1],
      JSON.stringify({
        requestedAt: new Date().toISOString(),
        requestedBy: operator,
      }),
    ],
  );
  const refused: string[] = [];
  for (const width of [1440, 390]) {
    const { page, context } = await app.page(viewer, company, width, "dark");
    page.on("response", (response) => {
      if (response.status() === 403) refused.push(response.url());
    });
    await page.goto(
      new URL(`#finding/${shared.ids[1]}`, page.url()).toString(),
    );
    await heading(page, shared.titles[1]!).waitFor();
    await page.waitForLoadState("networkidle");
    await page.getByText("Keep the saved total.", { exact: true }).waitFor();
    await page.getByText("Manual check", { exact: true }).waitFor();
    await page.getByText("No deploys are connected to this project.").waitFor();
    for (const name of [
      "Mark fixed",
      "Undo",
      "Check now",
      "Set up draft fixes",
    ])
      assert.equal(await page.getByRole("button", { name }).count(), 0, name);
    assert.equal(
      await page.getByRole("combobox", { name: "State", exact: true }).count(),
      0,
    );
    assert.equal(
      await page.getByRole("button", { name: "Add repository" }).count(),
      0,
    );
    // Reading, copying and downloading are all the menu holds.
    await page
      .getByRole("button", { name: "More actions", exact: true })
      .click();
    await page.getByRole("menu").waitFor();
    assert.deepEqual(await page.getByRole("menuitem").allInnerTexts(), [
      "Priority, assignee and tags",
      "Copy link",
      "Copy page address",
      "Copy report",
      "Download report",
    ]);
    await page.keyboard.press("Escape");
    // The end of the report can be reached, clear of the phone's navigation.
    await page.evaluate(() =>
      window.scrollTo({ top: document.body.scrollHeight }),
    );
    await page
      .getByRole("button", { name: "Bug history and grouping" })
      .click({ trial: true });
    assert(
      await page
        .getByRole("button", { name: "Bug history and grouping" })
        .evaluate((element) => {
          const box = element.getBoundingClientRect();
          const top = document.elementFromPoint(
            box.x + box.width / 2,
            box.y + box.height / 2,
          );
          return !!top && element.contains(top);
        }),
      `The last row is covered at ${width}px`,
    );
    await page.evaluate(() => window.scrollTo({ top: 0 }));
    assert.deepEqual(
      (await app.audit(page, `viewer-${width}`)).findings,
      [],
      `viewer ${width}`,
    );
    await context.close();
  }
  // A live run alone cannot prove deployment. Only the matching recorded
  // attempt links this fix and the current production event to that run.
  const issue = shared.ids[1]!;
  const rule = randomUUID(),
    blocker = randomUUID(),
    requestedAt = new Date().toISOString();
  const commit = "a".repeat(40);
  await f.pool.query(
    "INSERT INTO lux_github_installations(owner,installation_id,account_login,github_user_id,access_box) VALUES($1,42,'shop',3,'offline')",
    [company],
  );
  await f.pool.query(
    `INSERT INTO lux_deployment_rules(id,owner,installation_id,repository_id,repository_name,agent_id)
    SELECT $2,owner,42,34,'shop/cart',id FROM lux_records WHERE owner=$1 AND kind='agent' AND data->>'projectId'=$3 LIMIT 1`,
    [company, rule, shared.projects[0]],
  );
  await f.pool.query(
    `UPDATE lux_records SET data=data||jsonb_build_object('fixRequest',$3::jsonb)
    WHERE owner=$1 AND kind='finding' AND id=$2`,
    [
      company,
      issue,
      {
        requestedAt,
        requestedBy: operator,
        mergedRevision: commit,
        mergeCommit: commit,
        mergedRepository: "shop/cart",
        mergedRepositoryId: 34,
        mergedAt: requestedAt,
      },
    ],
  );
  const verify = async (label: string, message: string) => {
    for (const user of [viewer, operator])
      for (const width of [320, 390, 1440]) {
        const { page, context } = await app.page(
          user,
          company,
          width === 320 ? 390 : width,
          user === viewer ? "dark" : "light",
        );
        try {
          if (width === 320) await page.setViewportSize({ width, height: 844 });
          await page.goto(new URL("#finding/" + issue, page.url()).href);
          const block = page.getByRole("region", { name: "Fix check" });
          await block
            .getByText(label, { exact: true })
            .waitFor({ timeout: 6000 });
          assert.equal(
            await block.locator("p").first().textContent(),
            label + " " + message,
          );
          assert.equal(
            await block.getByRole("button", { name: "Undo" }).count(),
            user === operator ? 1 : 0,
          );
          assert.equal(
            await block.getByRole("button", { name: "Check now" }).count(),
            user === operator && label !== "Agent busy" ? 1 : 0,
          );
          if (user === viewer)
            assert.equal(await block.getByRole("button").count(), 0);
          assert.equal(
            await page.evaluate(
              () =>
                document.documentElement.scrollWidth -
                document.documentElement.clientWidth,
            ),
            0,
          );
          await page.screenshot({
            path: `${app.output}/${label}-${user === operator ? "operator" : "viewer"}-${width}.png`,
          });
        } finally {
          await context.close();
        }
      }
  };
  await verify(
    "Waiting for deployment",
    "Lux needs a successful production deployment that includes this fix.",
  );
  await f.pool.query(
    `INSERT INTO lux_deployment_events(rule_id,deployment_id,status_id,result,production_project_id,production_repository_id,production_installation_id,production_sha,production_created_at,production_success_at)
     VALUES($1,2,3,'queued',$2,34,42,$3,now(),now())`,
    [rule, shared.projects[0], commit],
  );
  await f.pool.query(
    `INSERT INTO lux_records(owner,kind,id,data)
     SELECT owner,'run',$2,data||$3::jsonb FROM lux_records WHERE owner=$1 AND kind='run' AND data->>'projectId'=$4 LIMIT 1`,
    [
      company,
      blocker,
      { id: blocker, state: "running", completedAt: null },
      shared.projects[0],
    ],
  );
  await verify("Verification pending", "Lux hasn’t started the fix check yet.");
  await f.pool.query(
    `INSERT INTO lux_deployment_fix_attempts(rule_id,deployment_id,finding_id,requested_at,retry_at,blocked_by)
    VALUES($1,2,$2,$3,now(),$4)`,
    [rule, issue, requestedAt, blocker],
  );
  await verify(
    "Agent busy",
    "The fix was deployed. Another run is blocking the check.",
  );
  assert.deepEqual(refused, [], "Nothing is sent that the role cannot do");
  console.log("Findings workspace checks passed.");
} finally {
  await app.close();
  await f.close();
}
