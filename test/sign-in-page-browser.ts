// Failure cases: a page opened the moment the dashboard shows after signing in
// gives way to Findings, or loses its address, when the refresh Clerk asks for
// arrives; keeping it breaks Back to the dashboard's first page; another page
// shows for a moment when the dashboard takes the place of its loading frame;
// the refresh builds the dashboard again, and typed text or the scroll is lost.
// Uses the production Next server and PostgreSQL. Clerk's own form needs Clerk,
// so the test takes the same steps through Next's router that its library takes.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chromium, type Page } from "playwright";
import { clerkBuildFixture } from "./clerk-build-fixture.ts";
import { createHostedHTTPFixture } from "./hosted-http-fixture.ts";
import { performanceDatabase } from "./performance-database.ts";

type NextWindow = Window & {
  kept?: boolean;
  wrote?: boolean;
  next: { router: { push(url: string): void; refresh(): void } };
};
const database = await performanceDatabase();
process.env.LUX_TEST_DATABASE_URL = database.url;
const browser = await chromium.launch();
let app: Awaited<ReturnType<typeof createHostedHTTPFixture>> | undefined;
try {
  app = await createHostedHTTPFixture({ LUX_RUNTIME: "local" });
  const { origin, pool, token } = app;
  const clerk = clerkBuildFixture();
  for (const width of [1440, 390])
    for (const loading of [true, false]) {
      const at = `${width}, ${loading ? "while the dashboard loads" : "once it is ready"}`;
      const context = await browser.newContext({
        viewport: { width, height: 844 },
        reducedMotion: "reduce",
      });
      await context.route(`${clerk.issuer}/**`, (route) => route.abort());
      const page = await context.newPage();
      page.setDefaultTimeout(30_000);
      // Notes when Next's router writes the bare address over the page.
      await page.addInitScript(() => {
        const { replaceState } = History.prototype;
        History.prototype.replaceState = function (state, unused, url) {
          if (url === "/" && location.hash)
            Object.assign(window, { wrote: true });
          replaceState.call(this, state, unused, url);
        };
      });
      await page.goto(`${origin}/sign-in`);
      await page.waitForFunction(() => "next" in window);
      await context.addCookies(
        [
          { name: "__client_uat", value: `${Math.floor(Date.now() / 1000)}` },
          {
            name: "__session",
            value: token(`user_token_email_${randomUUID()}`),
          },
        ].map((cookie) => ({ ...cookie, url: origin })),
      );
      const heading = (name: string) =>
        page.getByRole("heading", { name, level: 1, exact: true }).waitFor();
      // The frame shows at once, and the dashboard when its data is read.
      const held = await pool.connect();
      await held.query("BEGIN");
      if (loading)
        await held.query("LOCK TABLE lux_records IN ACCESS EXCLUSIVE MODE");
      await page.evaluate(() => {
        Object.assign(window, { kept: true });
        (window as unknown as NextWindow).next.router.push("/");
      });
      await page.waitForURL((url) => url.pathname === "/");
      if (!loading) await page.waitForURL(/#findings/);
      await page
        .locator(width === 1440 ? ".lux-sidebar" : ".mobile-menu-bar")
        .getByText("Agents", { exact: true })
        .click();
      await page.waitForURL(/#agents$/);
      await page.evaluate(() =>
        (window as unknown as NextWindow).next.router.refresh(),
      );
      await page.waitForFunction(() => (window as unknown as NextWindow).wrote);
      await held.query("COMMIT");
      held.release();
      // Long enough for the dashboard to take the frame's place.
      await page.waitForTimeout(2500);
      assert.equal(new URL(page.url()).hash, "#agents", at);
      await heading("Agents");

      // Back is not such a write.
      await page.goBack();
      await heading("Findings");
      assert.match(new URL(page.url()).hash, /^(#findings.*)?$/, at);
      await page.goForward();
      await heading("Agents");
      assert.equal(new URL(page.url()).hash, "#agents", at);

      // Nor are the pages after it, there and back.
      const pages = ["Runs", "Reviews"] as const;
      for (const name of pages) {
        await page
          .locator(width === 1440 ? ".lux-sidebar" : ".mobile-menu-bar")
          .getByText(name, { exact: true })
          .click();
        await heading(name);
      }
      await page.goBack();
      await heading("Runs");
      await page.goBack();
      await heading("Agents");
      assert.equal(new URL(page.url()).hash, "#agents", at);
      await page.goBack();
      await heading("Findings");
      for (const name of ["Agents", ...pages]) {
        await page.goForward();
        await heading(name);
      }
      assert(
        await page.evaluate(() => (window as unknown as NextWindow).kept),
        `${at}: the page loaded again`,
      );
      await context.close();
      console.log(`ok   ${at}`);
    }

  // Every page shown from the click on, with a slow server.
  const user = `user_token_email_${randomUUID()}`;
  const owner = `clerk:${user}`;
  const now = new Date().toISOString();
  const project = {
    id: randomUUID(),
    name: "Shop",
    origin: "https://shop.example",
    createdAt: now,
  };
  const agent = {
    id: randomUUID(),
    projectId: project.id,
    name: "Checkout",
    createdAt: now,
  };
  const run = {
    id: randomUUID(),
    agentId: agent.id,
    state: "completed",
    createdAt: now,
    completedAt: now,
    snapshot: { agent, project },
  };
  const findings = Array.from({ length: 30 }, (_, index) => {
    const id = randomUUID();
    return {
      id,
      projectId: project.id,
      runId: run.id,
      createdAt: now,
      title: `Order ${index} is lost`,
      severity: "high",
      status: "confirmed",
      surface: "https://shop.example/pay",
      expected: "It is placed.",
      actual: "It is rejected.",
      steps: "Pay.",
      basis: "Checkout offers to pay.",
      verification: "Reproduced.",
      evidenceIds: [],
      fingerprint: id,
    };
  });
  await fetch(`${origin}/api/state`, {
    headers: { origin, cookie: app.headers(user).cookie },
  });
  for (const [kind, record] of [
    ["project", project],
    ["agent", agent],
    ["run", run],
    ...findings.map((item) => ["finding", item] as const),
  ] as const)
    await pool.query(
      "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4)",
      [owner, kind, record.id, JSON.stringify(record)],
    );
  type Look = { address: string; page: string; mark: string };
  type Shown = Window & { shown: Look[] };
  /** Notes every page and navigation mark that is visible, at each change. */
  const watch = () => {
    const shown: Look[] = [];
    Object.assign(window, { shown });
    const look = () => {
      if (!document.body) return;
      const seen = (selector: string) =>
        [...document.querySelectorAll(selector)].filter((element) =>
          element.checkVisibility({ visibilityProperty: true }),
        );
      const page = [
        ...seen("main h1").map((heading) => heading.textContent),
        ...(seen(".finding-none").length ? ["no finding open"] : []),
        ...(seen(".finding-bar, [data-finding-title]").length
          ? ["a finding"]
          : []),
      ].join(", ");
      const mark = seen(
        innerWidth < 900
          ? ".mobile-menu-bar a[aria-current]"
          : '.lux-sidebar [data-sidebar="menu-button"][data-active]',
      )
        .filter(
          (row) => getComputedStyle(row).backgroundColor !== "rgba(0, 0, 0, 0)",
        )
        .map((row) => (row as HTMLElement).innerText.split("\n")[0])
        .join();
      const address = location.pathname + location.hash;
      const last = shown.at(-1);
      if (last?.address !== address || last.page !== page || last.mark !== mark)
        shown.push({ address, page, mark });
    };
    new MutationObserver(look).observe(document, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    });
  };
  const places = [
    { name: "Agents", address: "/#agents", page: /^Agents$/, mark: "Agents" },
    { name: "Runs", address: "/#runs", page: /^Runs$/, mark: "Runs" },
    {
      name: "Reviews",
      address: "/reviews",
      page: /^Reviews$/,
      mark: "Reviews",
    },
    { name: "Usage", address: "/#usage", page: /^Usage/, mark: "" },
    {
      name: "a project's findings",
      address: `/#findings?projectId=${project.id}&snooze=active&feedStatus=needs_review`,
      page: /^Findings(, no finding open)?$/,
      mark: "Shop",
    },
    {
      name: "a finding",
      address: `/#finding/${findings[0]!.id}`,
      page: /a finding$|^Order 0 is lost$/,
      mark: "Findings",
    },
    {
      name: "an unknown name",
      address: "/#console",
      page: /^Findings(, no finding open)?$/,
      mark: "Findings",
    },
  ];
  const wrong: string[] = [];
  const check = async (
    page: Page,
    how: string,
    place: (typeof places)[number],
  ) => {
    await page.waitForTimeout(2500);
    const shown = await page.evaluate(() => (window as unknown as Shown).shown);
    // Right after a click the last page stays until the next one is there.
    const start = shown.findIndex(({ address }) => address === place.address);
    const before = shown[start - 1];
    let left = !before;
    const width = page.viewportSize()!.width;
    const faults = shown.slice(start).filter(({ page, mark }) => {
      left ||= page !== before!.page || mark !== before!.mark;
      return (
        left &&
        ((page &&
          !place.page.test(page) &&
          // On a wide screen the list is beside the finding, and can be first.
          !(
            width === 1440 &&
            place.name === "a finding" &&
            page === "Findings"
          )) ||
          // A phone has no row for a project.
          (mark &&
            mark !==
              (width === 390 && place.mark === "Shop"
                ? "Findings"
                : place.mark)))
      );
    });
    const last = shown.at(-1);
    const what = `${how} ${place.name} at ${width}`;
    if (process.env.SHOW) console.log(JSON.stringify(shown));
    if (start < 0 || faults.length || !place.page.test(last?.page ?? ""))
      wrong.push(`${what}: ${JSON.stringify(shown)}`);
    console.log(`${wrong.at(-1)?.startsWith(what) ? "FAIL" : "ok  "} ${what}`);
  };
  for (const width of [1440, 390]) {
    const errors: string[] = [];
    const enter = async () => {
      const context = await browser.newContext({
        viewport: { width, height: 844 },
        reducedMotion: "reduce",
      });
      await context.route(`${clerk.issuer}/**`, (route) => route.abort());
      await context.addInitScript(watch);
      const page = await context.newPage();
      page.setDefaultTimeout(30_000);
      page.on("console", (message) => {
        if (/React error|hydrat/i.test(message.text()))
          errors.push(message.text());
      });
      page.on("pageerror", (error) => errors.push(error.message));
      const signIn = () =>
        context.addCookies(
          [
            { name: "__client_uat", value: `${Math.floor(Date.now() / 1000)}` },
            { name: "__session", value: token(user) },
          ].map((cookie) => ({ ...cookie, url: origin })),
        );
      return { context, page, signIn };
    };
    const slowly = async (act: () => Promise<unknown>) => {
      const held = await pool.connect();
      await held.query("BEGIN");
      await held.query("LOCK TABLE lux_records IN ACCESS EXCLUSIVE MODE");
      await act();
      await new Promise((resolve) => setTimeout(resolve, 400));
      await held.query("COMMIT");
      held.release();
    };
    for (const place of places) {
      const { context, page, signIn } = await enter();
      await page.goto(`${origin}/sign-in`);
      await page.waitForFunction(() => "next" in window);
      await signIn();
      await slowly(async () => {
        await page.evaluate(() =>
          (window as unknown as NextWindow).next.router.push("/"),
        );
        await page.waitForURL((url) => url.pathname === "/");
        const bar = page.locator(
          width === 1440 ? ".lux-sidebar" : ".mobile-menu-bar",
        );
        await bar.waitFor();
        // Its panel would be empty.
        if (width === 390)
          assert(
            await bar.getByRole("button", { name: "Settings" }).isDisabled(),
          );
        if (["Agents", "Runs", "Reviews"].includes(place.name))
          await bar.getByText(place.name, { exact: true }).click();
        else
          await page.evaluate((address) => {
            window.location.hash = address.slice(1);
          }, place.address);
      });
      await check(page, "after sign-in,", place);
      if (["Agents", "Runs", "Reviews"].includes(place.name))
        assert.equal(
          await page.evaluate(
            () =>
              (document.activeElement as HTMLElement).innerText.split("\n")[0],
          ),
          place.name,
          `Focus after sign-in at ${width}`,
        );
      if (width === 390)
        await page
          .locator(".mobile-menu-bar button:enabled")
          .getByText("Settings")
          .waitFor();

      await page.goto("about:blank");
      await slowly(() =>
        page.goto(origin + place.address, { waitUntil: "commit" }),
      );
      await check(page, "opened,", place);
      // It opens the findings, so the server's page is right and stays visible.
      if (place.name === "an unknown name")
        assert.equal(await page.locator("html[data-elsewhere]").count(), 0);
      await page.reload();
      await check(page, "reloaded,", place);
      await context.close();
    }

    // Once the dashboard is there, a refresh keeps it.
    const { context, page, signIn } = await enter();
    await signIn();
    await page.goto(`${origin}/#findings`);
    await page.locator('[data-inbox-ready="true"]').waitFor();
    const list = width === 1440 ? ".finding-inbox-list" : "html";
    const scroll = () =>
      page.locator(list).evaluate((element) => element.scrollTop);
    await page.locator(list).evaluate((element) => element.scrollTo(0, 500));
    await page.keyboard.press("ControlOrMeta+k");
    const field = page.getByPlaceholder("Search", { exact: true });
    await field.fill("typed text");
    const top = await scroll();
    assert(top > 0, "The list was scrolled");
    await page
      .locator(".app-main")
      .evaluate((main) => main.setAttribute("data-same", ""));
    await slowly(() =>
      page.evaluate(() =>
        (window as unknown as NextWindow).next.router.refresh(),
      ),
    );
    await page.waitForTimeout(1500);
    assert.equal(await field.inputValue(), "typed text");
    assert.equal(await scroll(), top, "The list kept its place");
    assert.equal(await page.locator(".app-main[data-same]").count(), 1);
    await context.close();
    assert.deepEqual(errors, [], `${width}: hydration`);
    console.log(`ok   a refresh keeps the page at ${width}`);
  }
  assert.deepEqual(wrong, [], wrong.join("\n"));
} finally {
  await browser.close();
  await app?.close();
  await database.close();
}
