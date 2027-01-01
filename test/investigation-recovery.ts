import type { Locator } from "playwright";
import type { enterpriseBrowser } from "./enterprise-browser.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { enterpriseFixture } from "./enterprise-fixture.ts";

type Fixture = Awaited<ReturnType<typeof enterpriseFixture>>;

// A check must never run setup, even for a key that has never reached Lux.
export async function checkInvestigationReceipt(
  f: Fixture,
  user: string,
  workspace: string,
) {
  const body = { project: { origin: "https://github.com/northwind/invoices" } };
  const headers = { "idempotency-key": randomUUID() };
  const setup = (input: object) =>
    f.call(user, "/setup", "POST", input, workspace, undefined, headers);
  const empty = await setup({ check: body });
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.data, { agent: null });
  const created = await setup(body);
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const saved = await setup({ check: body });
  assert.equal(saved.response.headers.get("idempotency-replayed"), "true");
  assert.equal(saved.data.agent.id, created.data.agent.id);
  assert.equal(
    (await setup({ check: { ...body, reuseProject: true } })).status,
    409,
  );
  await f.pool.query(
    "UPDATE lux_workspace_members SET role='viewer' WHERE owner=$1 AND actor=$2",
    [workspace, "clerk:" + user],
  );
  const denied = await setup({ check: body });
  assert.equal(denied.status, 403);
  assert.equal(denied.data.agent, undefined);
  assert.equal(
    (await f.call(user, "/state", "GET", undefined, workspace)).data
      .investigationDraftKey,
    undefined,
  );
}

type Browser = Awaited<ReturnType<typeof enterpriseBrowser>>;

export async function recoverInvestigation(
  f: Fixture,
  app: Browser,
  user: string,
  workspace: string,
  width: number,
) {
  const owner = workspace || "clerk:" + user;
  const repo = "acme/storefront";
  const scheme = workspace ? "light" : "dark";
  const origin = process.env.APP_ORIGIN!;
  const stored = async (agents: number, schedules = agents) => {
    const { rows } = await f.pool.query(
      "SELECT data FROM lux_records WHERE owner=$1 AND kind='agent' ORDER BY sequence",
      [owner],
    );
    assert.deepEqual(
      [
        rows.length,
        rows.filter(({ data }) => data.cronExpression && data.nextRunAt).length,
      ],
      [agents, schedules],
    );
    return rows.map((r) => r.data);
  };
  const project = await f.call(
    user,
    "/projects",
    "POST",
    { origin: "https://github.com/" + repo },
    workspace,
  );
  assert.equal(project.status, 201);
  const first = await app.page(user, workspace, width, scheme);
  const { context } = first;
  let page = first.page;
  const keys: string[] = [];
  let release!: () => void, confirm!: () => void;
  const late = new Promise<void>((resolve) => {
    release = resolve;
  });
  const committed = new Promise<void>((resolve) => {
    confirm = resolve;
  });
  const errors: string[] = [];
  context.on("weberror", (e) => errors.push(String(e.error())));
  let loss = "gateway";
  let offline = false;
  let expire = false;
  await context.route("**/api/setup", async (route) => {
    const sent = route.request(),
      body = sent.postDataJSON(),
      headers = await sent.allHeaders();
    keys.push(headers["idempotency-key"]!);
    if (expire)
      return route.fulfill({
        status: 401,
        json: { error: "Sign in to continue." },
      });
    if (body.check) {
      if (offline) return route.abort("connectionreset");
      return route.fallback();
    }
    if (loss === "before") return route.abort("connectionreset");
    if (!loss) return route.fallback();
    if (loss === "refused") headers["x-lux-csrf"] = "stale";
    const answer = await f.call(
      user,
      "/setup",
      "POST",
      body,
      undefined,
      undefined,
      headers,
    );
    if (loss === "refused") {
      assert.equal(answer.status, 403);
      return route.fulfill({ status: 403, json: answer.data });
    }
    assert.equal(answer.status, 201, JSON.stringify(answer.data));
    if (loss === "late") {
      confirm();
      await late;
      return route.fulfill({ status: 201, json: answer.data });
    }
    return route.fulfill({ status: 502, json: { error: "Bad gateway." } });
  });
  const open = async (tab = page) => {
    tab.setDefaultTimeout(6000);
    await tab.goto(origin + "/#agents");
    const button = tab.locator("#new-agent");
    const field = tab.locator("#first-repository");
    await button.or(field).waitFor();
    const form = tab.locator("#new-investigation");
    if (await field.isVisible()) {
      await field.fill(repo);
      await tab.getByRole("button", { name: "Continue", exact: true }).click();
    } else {
      await button.press("Enter");
      await form.getByLabel("Public repository address").fill(repo);
      await form.getByRole("button", { name: "Continue", exact: true }).click();
    }
    await form.locator("#investigation-branch").waitFor();
    return form;
  };
  const schedule = async (form: Locator) => {
    const runOn = form.getByLabel("Run on", { exact: true });
    if (await runOn.count()) await runOn.selectOption("schedule");
    else await form.getByRole("button", { name: "On a schedule" }).click();
    await form.locator("#f-scheduleTimeZone").selectOption("America/New_York");
    await form.locator("#f-scheduleTime").fill("07:00");
  };
  const drafts = () =>
    page.evaluate(() =>
      Object.entries(localStorage).filter(([key]) =>
        key.startsWith("lux-investigation:"),
      ),
    );
  const shot = async (name: string) => {
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({
      path: `${app.output}/rows-${name}-${width}-${scheme}.png`,
    });
  };
  const edge = () =>
    page
      .locator(
        "#new-investigation .dialog-heading > div:first-child, #new-investigation.connected-panel > :first-child",
      )
      .evaluate((e) => e.getBoundingClientRect().left);
  // Lux kept what a recovery shows, so leaving it asks nothing.
  const leave = async (tab = page) => {
    const back = tab.locator(".agent-create header a");
    if (await back.count()) await back.click();
    else await tab.keyboard.press("Escape");
    await tab.locator("#new-investigation").waitFor({ state: "detached" });
  };
  const save = () => page.locator("#save-investigation");
  const again = () =>
    page.getByRole("button", { name: "Try again", exact: true });
  const saved = (tab = page) =>
    tab.locator("#new-investigation").filter({
      has: tab.getByRole("heading", { name: "Investigation saved" }),
    });
  const another = () => saved().getByRole("button", { name: "Create another" });
  const openSaved = () =>
    saved().getByRole("button", { name: "Open investigation" });
  try {
    let form = await open();
    const left = await edge();
    await schedule(form);
    await save().click();
    await again().waitFor();
    assert.equal(await edge(), left);
    await shot("offline");
    const [original] = await stored(1);
    const persisted = await drafts();
    assert.equal(persisted.length, 1);
    assert(!JSON.stringify(persisted).includes(repo));
    offline = true;
    const failed = page.waitForEvent("requestfailed", (req) =>
      req.url().endsWith("/api/setup"),
    );
    await again().press("Enter");
    await failed;
    await again().waitFor();
    assert.deepEqual(await drafts(), persisted);
    offline = false;
    if (workspace) {
      // Same profile and repository. Switch only the person, then only the
      // workspace. Neither form should restore the operator's schedule.
      const admin = (
        await f.pool.query(
          "SELECT owner_actor FROM lux_workspaces WHERE owner=$1",
          [workspace],
        )
      ).rows[0].owner_actor.slice(6);
      for (const [actor, selected] of [
        [admin, workspace],
        [user, "clerk:" + user],
      ] as const) {
        const separate = await context.newPage();
        await separate.route("**/api/**", async (route) => {
          const req = route.request(),
            url = new URL(req.url());
          const r = await f.call(
            actor,
            url.pathname.slice(4) + url.search,
            req.method(),
            req.postData() ? req.postDataJSON() : undefined,
            undefined,
            undefined,
            { ...(await req.allHeaders()), "x-lux-workspace": selected },
          );
          return route.fulfill({ status: r.status, json: r.data });
        });
        const separateForm = await open(separate);
        assert.equal(await separateForm.locator("#f-scheduleTime").count(), 0);
        await separate.close();
      }
      assert.deepEqual(await drafts(), persisted);
    }
    await page.reload();
    form = await open();
    assert.equal(await form.locator("#f-scheduleTime").inputValue(), "07:00");
    // The first agent starts in a window, and later ones on a page.
    const pageLeft = await edge();
    await save().click();
    await saved().waitFor();
    assert.equal(await edge(), pageLeft);
    assert.deepEqual(await drafts(), []);
    assert.equal(new Set(keys).size, 1);
    await stored(1);
    await shot("saved");
    await openSaved().press("Enter");
    await page.waitForURL("**/#agent/" + original.id);
    await page.locator(".agent-detail-view").waitFor();

    form = await open();
    await schedule(form);
    await save().click();
    await again().waitFor();
    await stored(2);
    await page.close();
    page = await context.newPage();
    form = await open();
    await form.locator("#investigation-branch").selectOption("release");
    await form.locator("#f-scheduleTime").fill("09:00");
    expire = true;
    await save().click();
    await page.waitForURL((url) => url.pathname === "/sign-in");
    expire = false;
    form = await open();
    assert.equal(
      await form.locator("#investigation-branch").inputValue(),
      "release",
    );
    assert.equal(await form.locator("#f-scheduleTime").inputValue(), "09:00");
    await save().click();
    await saved().waitFor();
    assert.deepEqual(
      await saved().locator(".recovery-rows > *").allTextContents(),
      [
        "",
        "Saved",
        "Unsaved",
        "Branch",
        "main",
        "release",
        "Weekdays",
        "7 AM ET",
        "9 AM ET",
      ],
    );
    await shot("edited");
    await stored(2);
    await another().click();
    assert.equal(
      await form.locator("#investigation-branch").inputValue(),
      "release",
    );
    assert.equal(await form.locator("#f-scheduleTime").inputValue(), "09:00");
    loss = "";
    await save().click();
    await form.waitFor({ state: "detached" });
    assert.notEqual(keys.at(-1), keys.at(-2));
    const third = (await stored(3))[2];
    assert.equal(third.branch, "release");
    assert.equal(third.cronExpression, "0 9 * * 1,2,3,4,5");

    // A check without a receipt restores the form. Only its next submit writes.
    form = await open();
    await schedule(form);
    loss = "before";
    await save().click();
    await again().waitFor();
    await again().click();
    await save().waitFor();
    await stored(3);
    loss = "refused";
    await save().click();
    await form.getByText("Reload before making changes.").waitFor();
    assert.equal(keys.at(-3), keys.at(-1));
    await stored(3);
    assert.deepEqual(await drafts(), []);

    // Both forms were open before either sent anything. The first reply
    // arrives only after the second has read its receipt.
    const tab = await context.newPage();
    const other = await open(tab);
    await schedule(other);
    await other.locator("#investigation-branch").selectOption("release");
    await other.getByRole("button", { name: "Limits and permissions" }).click();
    await other.locator("#investigation-cost").fill("9");
    await other.locator("#investigation-minutes").fill("45");
    await other.locator("#f-scheduleTime").fill("09:00");
    loss = "late";
    await save().dblclick();
    await committed;
    assert.notEqual(keys.at(-1), keys.at(-2));
    await other.locator("#save-investigation").click();
    await saved(tab).waitFor();
    assert.deepEqual(
      await other.locator(".recovery-rows > *").allTextContents(),
      [
        "",
        "Saved",
        "Unsaved",
        "Branch",
        "main",
        "release",
        "Cost limit (USD)",
        "2.50",
        "9.00",
        "Time limit (minutes)",
        "120",
        "45",
        "Weekdays",
        "7 AM ET",
        "9 AM ET",
      ],
    );
    await tab.screenshot({
      path: `${app.output}/rows-several-${width}-${scheme}.png`,
    });
    if (width === 390) {
      await tab.setViewportSize({ width: 320, height: 568 });
      assert(
        await other.evaluate((el) =>
          [el, ...el.querySelectorAll(".recovery-rows")].every(
            (e) => e.scrollWidth <= e.clientWidth,
          ),
        ),
      );
    }
    await leave(tab);
    release();
    await form.waitFor({ state: "detached" });
    assert.equal(keys.at(-1), keys.at(-2));
    await stored(4);
    await tab.close();

    // Simulate credits becoming available in a second tab. It can change
    // both choices without sending provider credentials or starting a run.
    const changed = await context.newPage();
    await changed.route("**/api/state*", async (route) => {
      const state = await f.call(user, "/state", "GET", undefined, workspace);
      return route.fulfill({
        json: { ...state.data, prepaid: true, defaultModel: "gemini-4-carbon" },
      });
    });
    const choices = await open(changed);
    await schedule(choices);
    await choices
      .getByRole("button", { name: "Use Claude with Lux credits" })
      .click();
    await choices.locator("#schedule-payment").selectOption("customer_key");
    loss = "gateway";
    form = await open();
    await schedule(form);
    await save().click();
    await again().waitFor();
    await choices.locator("#save-investigation").click();
    await choices.getByText("Saved", { exact: true }).waitFor();
    assert.deepEqual(
      await choices.locator(".recovery-rows > *").allTextContents(),
      [
        "",
        "Saved",
        "Unsaved",
        "Pay with",
        "—",
        "My Anthropic key",
        "Model",
        "GPT-6.2 Sol",
        "Claude Sonnet 5.5",
      ],
    );
    await stored(5);
    await changed.close();
    await leave();

    loss = "before";
    form = await open();
    await schedule(form);
    await save().click();
    await again().waitFor();
    await leave();
    // A deliberate submit on a restored form saves on the first press, even
    // if the original request never arrived. The lookup alone cannot create.
    await page.reload();
    form = await open();
    loss = "";
    await save().click();
    await form.waitFor({ state: "detached" });
    assert.equal(new Set(keys.slice(-3)).size, 1);
    await stored(6);
    assert.deepEqual(await drafts(), []);

    // Opening an unscheduled save resumes the normal confirmation step.
    // Even a ready account must not start a paid run just by opening it.
    await page.route("**/api/state*", async (route) => {
      const state = await f.call(user, "/state", "GET", undefined, workspace);
      return route.fulfill({
        json: {
          ...state.data,
          providerKeys: { openai: { configured: true, validated: true } },
        },
      });
    });
    await page.reload();
    let runs = 0;
    await page.route("**/api/agents/*/preflight", (route) =>
      route.fulfill({ json: { ready: true, checks: [] } }),
    );
    await page.route("**/api/agents/*/runs", (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      runs++;
      return route.abort();
    });
    loss = "gateway";
    form = await open();
    await form.getByLabel("Run on", { exact: true }).selectOption("now");
    await save().click();
    await again().click();
    await openSaved().click();
    await page.locator("#confirm-start:enabled").waitFor();
    await page.keyboard.press("Escape");
    await page.locator("#preflight-dialog").waitFor({ state: "detached" });
    assert.equal(runs, 0);
    await stored(7, 6);

    loss = "before";
    form = await open();
    await schedule(form);
    await save().click();
    await again().waitFor();
    await leave();
    await page.clock.setFixedTime(new Date(Date.now() + 30 * 86400000));
    form = await open();
    assert.equal(await form.locator("#f-scheduleTime").count(), 0);
    assert.deepEqual(await drafts(), []);
    await stored(7, 6);
    assert.deepEqual(errors, []);
  } finally {
    release();
    await context.close();
  }
}
