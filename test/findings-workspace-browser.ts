// Failure cases: opening a finding on a wide screen hides the list or loses its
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
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Page } from "playwright";
import { enterpriseBrowser } from "./enterprise-browser.ts";
import { enterpriseFixture } from "./enterprise-fixture.ts";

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
const listTop = (page: Page) =>
  page.locator(".finding-inbox-list").evaluate((list) => list.scrollTop);
const reads = async (workspace: string, id: string, user: string) =>
  (
    await f.pool.query(
      "SELECT data->'readBy'->$3 AS at FROM lux_records WHERE owner=$1 AND kind='finding' AND id=$2",
      [workspace, id, user],
    )
  ).rows[0]?.at ?? undefined;
async function lockedFeatures(page: Page, name: string) {
  // The closed drawer of a phone waits off the screen, hidden from readers.
  const locked = page.locator(":not([aria-hidden=true] *).locked-feature", {
    hasText: name,
  });
  const shown = locked.filter({ visible: true });
  assert.equal(await shown.count(), 1, `${name} is shown once`);
  assert.match(await shown.innerText(), /^[A-Za-z ]+\s*Coming soon$/);
  assert.equal(
    await shown.evaluate(
      (element) =>
        element.matches("a, button, [role], [tabindex]") ||
        !!element.querySelector("a, button, input, [role], [tabindex]") ||
        !!element.closest("a, button, [role=button], [role=menuitem]"),
    ),
    false,
    `${name} is not a control`,
  );
  const before = page.url();
  await shown.click();
  assert.equal(page.url(), before, `${name} opens nothing`);
  assert.equal(await page.getByRole("dialog").count(), 0);
}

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
    // The first finding stands beside the list and stays unread.
    await heading(page, data.titles[0]!).waitFor();
    await page.waitForLoadState("networkidle");
    assert.equal(
      await row(page, data.ids[0]!).getAttribute("data-read"),
      "false",
    );
    assert.equal(await reads(records, data.ids[0]!, user), undefined);
    await page.getByText("No screenshot was saved.", { exact: true }).waitFor();
    await page
      .getByText("No suggested fix was saved.", { exact: true })
      .waitFor();
    for (const name of ["Agent swarm", "UI and UX findings"])
      await lockedFeatures(page, name);
    const words = await page.locator(".finding-inbox-title").innerText();
    assert.match(
      words,
      workspace ? /Northwind/ : /Personal workspace/,
      "The list names its own workspace",
    );

    // The three headers share one lower edge.
    const edges = await page.evaluate(() =>
      [
        ".lux-sidebar .workspace-switcher",
        ".finding-inbox .page-top",
        ".finding-bar",
      ].map((selector) => {
        const box = document.querySelector(selector)!.getBoundingClientRect();
        return { middle: box.top + box.height / 2, bottom: box.bottom };
      }),
    );
    for (const edge of edges)
      assert(Math.abs(edge.middle - edges[0]!.middle) <= 1, "Header centers");
    assert(
      Math.abs(edges[1]!.bottom - edges[2]!.bottom) <= 1,
      "Header lower edges",
    );
    // Many tags are counted; the names stay one hover away.
    const tagged = row(page, data.ids[4]!).getByText("3 tags", { exact: true });
    assert.equal(
      await tagged.getAttribute("title"),
      "checkout, delivery, mobile",
    );
    // With nothing in the list, the other side says why it is empty.
    const search = page.getByRole("searchbox", { name: "Search findings" });
    await search.fill("nothing matches this");
    await page.getByText("No finding open", { exact: true }).waitFor();
    await page
      .getByRole("button", { name: "Clear search and filters", exact: true })
      .click();
    await heading(page, data.titles[0]!).waitFor();

    // Filters, page and scroll position survive opening, reloading and Back.
    await page.getByRole("button", { name: "Filters", exact: true }).click();
    await page.getByLabel("Filter by severity", { exact: true }).click();
    await page.getByRole("option", { name: "High", exact: true }).click();
    await page
      .getByRole("button", { name: "Apply filters", exact: true })
      .click();
    await page.waitForFunction(
      () => document.querySelectorAll(".finding-list-row").length === 30,
    );
    assert.deepEqual((await app.audit(page, `${label}-list`)).findings, []);
    // At the narrowest split the workspace name shortens beside the buttons.
    await page.setViewportSize({ width: 1100, height: 960 });
    const [workspaceName, select] = await Promise.all([
      page.locator(".finding-workspace-trigger").boundingBox(),
      page.getByRole("button", { name: "Select", exact: true }).boundingBox(),
    ]);
    assert(workspaceName!.x + workspaceName!.width <= select!.x);
    await page.setViewportSize({ width: 1440, height: 960 });
    const listAddress = page.url();
    const target = data.ids[40]!;
    await row(page, target).scrollIntoViewIfNeeded();
    await Promise.all([
      page.waitForResponse(
        (response) => response.url().endsWith("/read") && response.ok(),
      ),
      row(page, target).getByRole("link").click(),
    ]);
    await heading(page, data.titles[40]!).waitFor();
    assert.equal(await row(page, target).getAttribute("data-read"), "true");
    const top = await listTop(page);
    assert(top > 0, "The list was scrolled");
    await page.reload();
    await heading(page, data.titles[40]!).waitFor();
    await page.waitForFunction(
      (expected) =>
        document.querySelectorAll(".finding-list-row").length === 30 &&
        Math.abs(
          document.querySelector(".finding-inbox-list")!.scrollTop - expected,
        ) <= 1,
      top,
    );
    await page
      .getByRole("button", {
        name: "Remove severity filter: High",
        exact: true,
      })
      .waitFor();
    // A second finding takes the place of the first in the history.
    await row(page, data.ids[42]!).getByRole("link").click();
    await heading(page, data.titles[42]!).waitFor();
    const opened = await listTop(page);
    await page.goBack();
    await page.waitForURL(listAddress);
    assert.equal(await page.locator(".finding-list-row").count(), 30);
    assert.equal(await listTop(page), opened, "Back leaves the list alone");

    // Arrow keys move and open, Enter reads, Escape returns to the row.
    // The usual order puts read findings last, so ask the list for the next one.
    const links = page.locator(".finding-list-title a");
    const titles = await links.allInnerTexts();
    const [current, next] = titles.slice(4, 6) as [string, string];
    await links.nth(4).focus();
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowDown");
    await heading(page, current).waitFor();
    await page.keyboard.press("ArrowDown");
    await heading(page, next).waitFor();
    assert.equal(
      await page.evaluate(() => document.activeElement?.textContent),
      next,
      "Focus stays in the list",
    );
    await page.keyboard.press("ArrowUp");
    await heading(page, current).waitFor();
    assert.equal(
      await page.evaluate(() => document.activeElement?.textContent),
      current,
    );
    await page.keyboard.press("Enter");
    await page.waitForFunction(() =>
      document.activeElement?.matches("[data-finding-title]"),
    );
    await page.keyboard.press("Escape");
    assert.equal(
      await page.evaluate(
        () =>
          document.activeElement?.closest(".finding-list-title")?.textContent,
      ),
      current,
    );

    // Opening findings leaves every row where it was, also after a refresh.
    await Promise.all([
      page.waitForResponse((response) =>
        response.url().endsWith("/api/findings/search"),
      ),
      page.evaluate(() =>
        document.dispatchEvent(new Event("visibilitychange")),
      ),
    ]);
    assert.deepEqual(await links.allInnerTexts(), titles);
    await row(page, data.ids[40]!).getByRole("link").click();
    await heading(page, data.titles[40]!).waitFor();

    // A change to the open finding shows in the list at once.
    await page.getByRole("combobox", { name: "State", exact: true }).click();
    await page.getByRole("option", { name: "Planned", exact: true }).click();
    await page
      .locator('.finding-list-group[data-state="planned"]')
      .filter({ has: row(page, data.ids[40]!) })
      .waitFor();
    await heading(page, data.titles[40]!).waitFor();

    // A project in the sidebar opens its findings; Findings opens them all.
    await page.locator(".sidebar-projects").getByText("Help center").click();
    await page.waitForFunction(
      () => document.querySelectorAll(".finding-list-row").length === 6,
    );
    assert.equal(
      await page.locator('.sidebar-projects [aria-current="page"]').innerText(),
      "Help center",
    );
    assert.match(page.url(), new RegExp(data.projects[1]!));
    await page.reload();
    await page.waitForFunction(
      () => document.querySelectorAll(".finding-list-row").length === 6,
    );
    await page.locator("#findings-nav").click();
    await page.waitForFunction(
      () => document.querySelectorAll(".finding-list-row").length === 50,
    );
    // The second page of the list is kept as well.
    await page.getByRole("button", { name: /next page/i }).click();
    await page.waitForFunction(
      () => document.querySelectorAll(".finding-list-row").length === 10,
    );
    const last = page.locator(".finding-list-row").last();
    const lastTitle = (await last.getByRole("link").innerText()).trim();
    await last.getByRole("link").click();
    await heading(page, lastTitle).waitFor();
    await page.reload();
    await heading(page, lastTitle).waitFor();
    await page.waitForFunction(
      () => document.querySelectorAll(".finding-list-row").length === 10,
    );
    // Filters set beside an open finding stay on the way back, also after a
    // reload.
    for (const reload of [false, true]) {
      await page.locator("#findings-nav").click();
      await page.waitForFunction(
        () => document.querySelectorAll(".finding-list-row").length === 50,
      );
      await page.locator(".finding-list-title a").first().click();
      await page.waitForURL(/#finding\//);
      await page
        .getByRole("searchbox", { name: "Search findings" })
        .fill("Finding 1");
      await page.waitForFunction(
        () => document.querySelectorAll(".finding-list-row").length === 10,
      );
      if (reload) {
        await page.reload();
        await page.waitForFunction(
          () => document.querySelectorAll(".finding-list-row").length === 10,
        );
      }
      await page.goBack();
      await page.waitForURL(/#findings\?.*search=Finding/);
      await page.waitForLoadState("networkidle");
      assert.equal(await page.locator(".finding-list-row").count(), 10);
      assert.equal(
        await page
          .getByRole("searchbox", { name: "Search findings" })
          .inputValue(),
        "Finding 1",
      );
      await page.getByRole("searchbox", { name: "Search findings" }).fill("");
      await page.waitForFunction(
        () => document.querySelectorAll(".finding-list-row").length === 50,
      );
    }

    // Arrow keys pass over a folded group.
    for (const [id, queueState] of [
      [data.ids[50]!, "planned"],
      [data.ids[52]!, "in_progress"],
    ])
      await f.pool.query(
        "UPDATE lux_records SET data=data||jsonb_build_object('queueState',$3::text) WHERE owner=$1 AND kind='finding' AND id=$2",
        [records, id, queueState],
      );
    await page.goto(
      new URL("#findings?severity=high&snooze=active", page.url()).toString(),
    );
    const group = (state: string) =>
      page.locator(`.finding-list-group[data-state="${state}"]`);
    await group("in_progress").waitFor();
    await group("planned").locator("summary").click();
    await group("triage").locator(".finding-list-title a").last().focus();
    await page.keyboard.press("ArrowDown");
    assert.equal(
      await page.evaluate(
        () =>
          document.activeElement?.closest<HTMLElement>(".finding-list-group")
            ?.dataset.state,
      ),
      "in_progress",
    );
    // Leaving Findings forgets its filters.
    await page.locator("#home-nav").click();
    await page.locator("#findings-nav").click();
    await page.waitForFunction(
      () => document.querySelectorAll(".finding-list-row").length === 50,
    );
    assert.deepEqual(errors, []);
    await context.close();

    // Phone: one screen at a time, and the same place on the way back.
    const phone = await app.page(user, workspace, 390, scheme);
    phone.page.setDefaultTimeout(10_000);
    await phone.page.goto(new URL("#findings", phone.page.url()).toString());
    await row(phone.page, data.ids[0]!).waitFor();
    await lockedFeatures(phone.page, "UI and UX findings");
    await phone.page
      .getByRole("searchbox", { name: "Search findings" })
      .fill("Finding 1");
    await phone.page.waitForFunction(
      () => document.querySelectorAll(".finding-list-row").length === 10,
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
    await phone.page.getByRole("link", { name: /findings$/ }).tap();
    await phone.page.waitForFunction(
      () => document.querySelectorAll(".finding-list-row").length === 10,
    );
    assert.equal(
      await phone.page
        .getByRole("searchbox", { name: "Search findings" })
        .inputValue(),
      "Finding 1",
    );
    await phone.page.goto(new URL("#agents", phone.page.url()).toString());
    await phone.page.getByRole("heading", { name: "Agents" }).waitFor();
    await lockedFeatures(phone.page, "Agent swarm");
    await phone.context.close();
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
    await page.getByText("Waiting for deploy", { exact: true }).waitFor();
    for (const name of [
      "Mark fixed",
      "More finding actions",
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
      await page.getByRole("button", { name: "Add project" }).count(),
      0,
    );
    assert.equal(await page.locator(".finding-list-actions").count(), 0);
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
  assert.deepEqual(refused, [], "Nothing is sent that the role cannot do");
  console.log("Findings workspace checks passed.");
} finally {
  await app.close();
  await f.close();
}
