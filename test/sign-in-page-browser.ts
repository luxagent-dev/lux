// Failure cases: a page opened the moment the dashboard shows after signing in
// gives way to Findings, or loses its address, when the refresh Clerk asks for
// arrives; keeping it breaks Back to the dashboard's first page; another page
// shows for a moment when the dashboard takes the place of its loading frame;
// the refresh builds the dashboard again, and typed text or the scroll is lost;
// the page area is empty while the dashboard starts, for good when some of its
// code never arrives, or again when other placeholders or the page take over;
// the list's placeholders blink, or start elsewhere than its titles;
// a page that isn't open is announced as the current one;
// while the dashboard starts, one row of the menu is paler than the others.
// Uses the production Next server and PostgreSQL. Clerk's own form needs Clerk,
// so the test takes the same steps through Next's router that its library takes.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chromium, type Page } from "playwright";
import {
  caseValues,
  signInJourneys,
  releaseCases,
  testMatrix,
} from "../scripts/test-cases.mjs";
import { checkAccountForms } from "./account-form-layout.ts";
import { clerkBuildFixture, refuseClerk } from "./clerk-build-fixture.ts";
import { createHostedHTTPFixture } from "./hosted-http-fixture.ts";
import { performanceDatabase } from "./performance-database.ts";

type NextWindow = Window & {
  kept?: boolean;
  wrote?: boolean;
  next: { router: { push(url: string): void; refresh(): void } };
};
/** The dashboard, with its data, has taken the place of the loading frame. */
const started = (page: Page) =>
  page.locator("main.app-main:not([aria-busy])").first().waitFor();
/** React keeps what the server streams in a hidden copy, here of the page or of
 * the list alone, until it takes its place. Call this once the page has loaded. */
const settled = (page: Page) =>
  page.waitForFunction(() => !document.querySelector('[hidden][id^="S:"]'));

// Each HTTP fixture creates and migrates its own database. Only start
// PostgreSQL when the runner hasn't already supplied a disposable server.
const database = process.env.LUX_TEST_DATABASE_URL
  ? undefined
  : await performanceDatabase();
if (database) process.env.LUX_TEST_DATABASE_URL = database.url;
const browser = await chromium.launch();
type App = Awaited<ReturnType<typeof createHostedHTTPFixture>>;
const clerk = clerkBuildFixture();

async function ownerRedirects() {
  // The owner form should start single sign-on without a second sign-in page.
  const app = await createHostedHTTPFixture({
    LUX_IDENTITY: "local",
    LUX_OWNER_EMAIL: "owner@forms.test",
    LUX_OWNER_PASSWORD: randomUUID(),
    LUX_REQUIRE_SSO: "true",
    LUX_OIDC_ISSUER: "https://id.forms.test",
    LUX_OIDC_CLIENT_ID: "forms",
    LUX_OIDC_CLIENT_SECRET: randomUUID(),
    LUX_OIDC_NAME: "Harbor",
  });
  try {
    const ownerPage = await browser.newPage();
    for (const [destination, expected] of [
      ["/?from=email#findings", "/?from=email#findings"],
      ["//outside.test", "/"],
    ] as const) {
      await ownerPage.goto(
        `${app.origin}/sign-in?password=owner&redirect_url=${encodeURIComponent(destination)}`,
      );
      assert.equal(
        await ownerPage
          .getByRole("link", { name: "Continue with Harbor" })
          .getAttribute("href"),
        `/sso/start?redirect_url=${encodeURIComponent(expected)}`,
      );
      console.log(`ok   owner redirect ${destination}`);
    }
    await ownerPage.close();
  } finally {
    await app.close();
  }
}

async function forms({ origin, pool, token }: App) {
  await checkAccountForms(browser, origin);
  console.log(`ok   account forms`);
  const focusFailures: string[] = [];
  // Clerk can finish before React reaches the server's waiting card.
  // Supply a ready, signed-out client before any page scripts run.
  for (const [width, [path, form]] of releaseCases(
    [1440, 390],
    [
      ["/sign-in", "Sign in form"],
      ["/sign-up", "Sign up form"],
    ],
  )) {
    const context = await browser.newContext({
      viewport: { width, height: 844 },
    });
    await context.addInitScript(() => {
      // A ready Clerk client may still be fetching the form. Let the test
      // inspect the waiting card before the first element arrives.
      function mount(node: HTMLElement, label: string) {
        window.addEventListener(
          "draw-form",
          () => {
            const form = document.createElement("form");
            form.textContent = label;
            const input = document.createElement("input");
            input.type = "email";
            form.append(input);
            node.append(form);
            // Clerk focuses the password field as soon as it mounts,
            // including when a refresh resumes the password step.
            function password() {
              sessionStorage.setItem("passwordStep", "yes");
              input.value = "";
              input.type = "password";
              input.focus();
            }
            if (sessionStorage.getItem("passwordStep")) password();
            form.onsubmit = (event) => {
              event.preventDefault();
              password();
            };
          },
          { once: true },
        );
        node.dataset.waitingForForm = "";
      }
      const client = {
        signIn: {},
        signUp: {},
        sessions: [],
        activeSessions: [],
      };
      const resources = {
        client,
        session: null,
        user: null,
        organization: null,
      };
      Object.assign(window, {
        Clerk: {
          ...resources,
          version: "6.0.0",
          loaded: true,
          status: "ready",
          isSignedIn: false,
          addListener(listener: (value: typeof resources) => void) {
            listener(resources);
            return () => {};
          },
          on(
            event: string,
            listener: (status: string) => void,
            options?: { notify: boolean },
          ) {
            if (event === "status" && options?.notify) listener("ready");
          },
          off() {},
          mountSignIn(node: HTMLElement) {
            mount(node, "Sign in form");
          },
          mountSignUp(node: HTMLElement) {
            mount(node, "Sign up form");
          },
          unmountSignIn() {},
          unmountSignUp() {},
        },
      });
    });
    await context.route(`${clerk.issuer}/**`, (route) =>
      route.fulfill({
        contentType: "text/javascript",
        headers: { "access-control-allow-origin": "*" },
        body: "",
      }),
    );
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    const session = await context.newCDPSession(page);
    await session.send("Emulation.setCPUThrottlingRate", { rate: 12 });
    // Hold the page scripts until the server's link has focus.
    let release!: () => void;
    const scripts = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/_next/static/**/*.js*", async (route) => {
      await scripts;
      await route.continue();
    });
    // The bar has a "Sign in" too.
    const link = page.getByRole("main").getByRole("link", {
      name: path === "/sign-in" ? "Sign up" : "Sign in",
      exact: true,
    });
    try {
      await page.goto(origin + path, { waitUntil: "commit" });
      await link.focus();
    } finally {
      release();
    }
    const host = page.locator("[data-waiting-for-form]");
    await host.waitFor({ state: "attached" });
    if (!(await link.evaluate((el) => el === document.activeElement)))
      focusFailures.push(`${path} at ${width}: link lost focus on hydration`);
    const waiting = page.getByRole("status", {
      name: "Loading " + path.slice(1),
    });
    assert.equal(await waiting.count(), 1, path);
    assert(await waiting.isVisible(), path);
    if (path === "/sign-up" && width === 390) {
      // Switch both ways while waiting. Even after the timeout, a late
      // form must replace the error without a reload.
      await link.click();
      await page.waitForURL((url) => url.pathname === "/sign-in");
      await page.getByRole("status", { name: "Loading sign-in" }).waitFor();
      await page
        .getByRole("main")
        .getByRole("link", { name: "Sign up", exact: true })
        .click();
      await page.waitForURL((url) => url.pathname === "/sign-up");
      await host.waitFor({ state: "attached" });
      await page
        .getByRole("alert")
        .getByText(/didn’t load/)
        .waitFor();
    }
    const draw = async () => {
      await page.evaluate(() => window.dispatchEvent(new Event("draw-form")));
      await page.getByText(form, { exact: true }).waitFor();
      await page.locator(".pending").waitFor({ state: "detached" });
    };
    await draw();
    assert.equal(await page.getByText(/didn’t load/).count(), 0);
    const email = host.locator('input[type="email"]');
    assert(!(await email.evaluate((el) => el === document.activeElement)));
    if (path === "/sign-in") {
      await email.fill("ivy@lux.test");
      await email.press("Enter");
      const password = host.locator('input[type="password"]');
      await password.waitFor();
      assert(await password.evaluate((el) => el === document.activeElement));
      await page.reload();
      await host.waitFor({ state: "attached" });
      await draw();
      await page.keyboard.type("abc");
      if ((await password.inputValue()) !== "abc")
        focusFailures.push(`Password at ${width}: typing lost on refresh`);
    }
    assert.deepEqual(errors, [], `${path} at ${width}: ${errors.join("\n")}`);
    await context.close();
    console.log(`ok   ${path} focus at ${width}`);
  }

  assert.deepEqual(focusFailures, []);

  for (const [width, loading] of releaseCases([1440, 390], [true, false])) {
    const at = `${width}, ${loading ? "while the dashboard loads" : "once it is ready"}`;
    const context = await browser.newContext({
      viewport: { width, height: 844 },
      reducedMotion: "reduce",
    });
    await context.route(`${clerk.issuer}/**`, refuseClerk);
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    // Notes when Next's router writes the bare address over the page, and every
    // write, so a failure says which one took the page away.
    await page.addInitScript(() => {
      const writes: string[] = [];
      Object.assign(window, { writes });
      for (const name of ["pushState", "replaceState"] as const) {
        const write = History.prototype[name];
        History.prototype[name] = function (state, unused, url) {
          const from = location.pathname + location.hash;
          writes.push(
            `${Math.round(performance.now())} ms: ${name} ${url} over ${from}, by ${state?.__NA ? "Next" : "Lux"}, dashboard ${document.querySelector(".lux-workspace") ? "shown" : "missing"}`,
          );
          if (name === "replaceState" && url === "/" && from !== "/")
            Object.assign(window, { wrote: true });
          write.call(this, state, unused, url);
        };
      }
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
    try {
      if (loading)
        await held.query("LOCK TABLE lux_records IN ACCESS EXCLUSIVE MODE");
      await page.evaluate(() => {
        Object.assign(window, { kept: true });
        (window as unknown as NextWindow).next.router.push("/");
      });
      await page.waitForURL((url) => url.pathname === "/");
      if (!loading) await page.waitForURL(/\/personal-[a-f0-9]+\/findings$/);
      await page
        .locator(width === 1440 ? ".lux-sidebar" : ".mobile-menu-bar")
        .getByText("Agents", { exact: true })
        .click();
      await page.waitForURL(
        loading ? /#agents$/ : /\/personal-[a-f0-9]+\/agents$/,
      );
      await page.evaluate(() =>
        (window as unknown as NextWindow).next.router.refresh(),
      );
      await page.waitForFunction(() => (window as unknown as NextWindow).wrote);
    } finally {
      await held.query("ROLLBACK");
      held.release();
    }
    await started(page);
    await page.waitForTimeout(500);
    const writes = await page.evaluate(
      () => (window as unknown as { writes: string[] }).writes,
    );
    assert.match(
      page.url(),
      /\/personal-[a-f0-9]+\/agents$/,
      `${at}, at ${page.url()} after:\n${writes.join("\n")}`,
    );
    await heading("Agents");

    // Back is not such a write.
    await page.goBack();
    // Back can reach the bare sign-in entry first. The heading alone
    // doesn't tell us when the workspace address has replaced it.
    await page.waitForURL(/\/personal-[a-f0-9]+\/findings$/);
    await heading("Findings");
    assert.match(page.url(), /\/personal-[a-f0-9]+\/findings$/, at);
    await page.goForward();
    await heading("Agents");
    assert.match(page.url(), /\/personal-[a-f0-9]+\/agents$/, at);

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
    assert.match(page.url(), /\/personal-[a-f0-9]+\/agents$/, at);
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
    await context.unrouteAll({ behavior: "ignoreErrors" });
    await context.close();
    console.log(`ok   ${at}`);
  }
}

async function dashboard(app: App, journey: string) {
  assert(
    journey === "desktop" || journey === "phone" || journey === "recovery",
    `Unknown sign-in journey: ${journey}`,
  );
  const { origin, pool, token } = app;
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
  const records = [
    ["project", project],
    ["agent", agent],
    ["run", run],
    ...findings.map((item) => ["finding", item] as const),
  ] as const;
  await pool.query(
    `INSERT INTO lux_records(owner,kind,id,data)
     SELECT $1, kind, (data->>'id')::uuid, data
     FROM jsonb_to_recordset($2) AS records(kind text, data jsonb)`,
    [owner, JSON.stringify(records.map(([kind, data]) => ({ kind, data })))],
  );
  const workspacePath =
    "/" +
    (await pool.query("SELECT lux_workspace_slug($1) AS slug", [owner])).rows[0]
      .slug;
  const readable = new Map([
    ["Agents", "agents"],
    ["Runs", "runs"],
    ["Reviews", "reviews"],
    ["Usage", "usage"],
    ["Settings", "settings/general"],
    ["a project's findings", "project/1/shop"],
    ["a finding", "finding/PER-1/order-0-is-lost"],
  ]);
  type Look = { address: string; page: string; mark: string };
  type Shown = Window & {
    shown: Look[];
    frames: string[];
    drawn: boolean;
    /** Where the title of a placeholder row was drawn. */
    bar?: { left: number; width: number };
  };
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
          ? ".mobile-menu-bar a[data-active]"
          : '.lux-sidebar [data-sidebar="menu-button"][data-active]',
      )
        .filter(
          (row) => getComputedStyle(row).backgroundColor !== "rgba(0, 0, 0, 0)",
        )
        .map((row) => (row as HTMLElement).innerText.split("\n")[0])
        .join();
      const address = location.hash ? "/" + location.hash : location.pathname;
      const last = shown.at(-1);
      if (last?.address !== address || last.page !== page || last.mark !== mark)
        shown.push({ address, page, mark });
    };
    // Count every painted frame, including one where the whole shell disappears.
    const frames: string[] = [];
    Object.assign(window, { frames, drawn: false });
    let waiting = false;
    let firstFrame: number | undefined;
    let signingIn = false;
    let list = "";
    const opaque = (element: Element | null): boolean =>
      !element ||
      (getComputedStyle(element).opacity !== "0" &&
        opaque(element.parentElement));
    const frame = () => {
      requestAnimationFrame(frame);
      // A colour can still change after the last change to the page.
      look();
      if (!document.body || location.protocol === "about:") return;
      if (location.pathname === "/sign-in") {
        signingIn = true;
        return;
      }
      firstFrame ??= performance.now();
      const drawn = [
        ...document.querySelectorAll(
          'button, .app-main :is(h1, h2, p, a, input, .placeholder-dot, [class*="placeholder"] > span)',
        ),
      ].some((element) => {
        // A route error replaces the entire dashboard with a Reload button.
        if (
          !element.closest(".app-main") &&
          element.textContent?.trim() !== "Reload"
        )
          return false;
        if (element.closest(".lux-sidebar, .mobile-topbar, .mobile-menu-bar"))
          return false;
        if (
          !element.matches(
            "input, [class*=placeholder], [class*=placeholder] > span",
          ) &&
          !element.textContent?.trim()
        )
          return false;
        const { width, height, top, bottom, left, right } =
          element.getBoundingClientRect();
        return (
          width &&
          height &&
          bottom > 0 &&
          top < innerHeight &&
          right > 0 &&
          left < innerWidth &&
          element.checkVisibility({ visibilityProperty: true }) &&
          opaque(element)
        );
      });
      const visible = (selector: string) =>
        [...document.querySelectorAll(selector)].some(
          (element) =>
            element.checkVisibility({ visibilityProperty: true }) &&
            opaque(element),
        );
      // The list's placeholders stay until its rows replace them.
      if (visible(".finding-list.pending")) {
        waiting = true;
        const bar = document
          .querySelector(
            ".finding-list.pending .finding-list-title .placeholder-line > span",
          )!
          .getBoundingClientRect();
        if (bar.width)
          Object.assign(window, { bar: { left: bar.left, width: bar.width } });
      } else if (
        !visible(".finding-inbox") ||
        visible(".finding-inbox-empty, .finding-list:not(.pending) > *")
      )
        waiting = false;
      else if (waiting) frames.push("list blinked");
      const route =
        location.hash.match(/^#(agents|runs)$/)?.[1] ??
        (!location.hash && location.pathname.match(/\/(agents|runs)$/)?.[1]) ??
        "";
      if (route !== list) list = "";
      if (route && visible(".placeholder-rows .placeholder-line > span"))
        list = route;
      if (
        list &&
        !visible(".placeholder-rows .placeholder-line > span") &&
        !visible(
          list === "agents" ? ".agent-list-row .name" : ".run-row .run-agent",
        )
      )
        frames.push(list + " rows blinked");
      const page = window as unknown as Shown;
      page.drawn ||= drawn;
      // A fresh document may still be waiting for its first 150ms fade.
      // Once sign-in gives way to the dashboard its title is there immediately.
      if (
        !drawn &&
        (page.drawn || signingIn || performance.now() - firstFrame > 500)
      )
        frames.push("empty");
      const announced = document.querySelector<HTMLElement>(
        '.starting :is(.lux-sidebar, .mobile-menu-bar) [aria-current="page"]',
      );
      if (announced)
        frames.push(`announced ${announced.innerText.split("\n")[0]}`);
    };
    frame();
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
      name: "Settings",
      address: "/#workspace/general",
      page: /^General$/,
      mark: "General",
      phoneMark: "",
    },
    {
      name: "a project's findings",
      address: `/#findings?projectId=${project.id}&snooze=active&feedStatus=needs_review`,
      page: /^Findings(, no finding open)?$/,
      mark: "Shop",
      phoneMark: "Findings",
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
    await started(page);
    const width = page.viewportSize()!.width;
    const expectedMark =
      width === 390 ? (place.phoneMark ?? place.mark) : place.mark;
    await page
      .waitForFunction(
        ({ page, mark }) => {
          const last = (window as unknown as Shown).shown.at(-1);
          return new RegExp(page).test(last?.page ?? "") && last?.mark === mark;
        },
        {
          page: place.page.source,
          mark: expectedMark,
        },
      )
      // What it shows instead is reported below.
      .catch(() => undefined);
    // The menu names the open page once the page's code has started.
    await page.locator(".lux-workspace:not(.starting)").waitFor();
    // For whatever would still take its place.
    await page.waitForTimeout(500);
    const shown = await page.evaluate(() => (window as unknown as Shown).shown);
    // Right after a click the last page stays until the next one is there.
    const path = readable.get(place.name);
    const canonical = path ? workspacePath + "/" + path : place.address;
    const start = shown.findIndex(
      ({ address }) => address === place.address || address === canonical,
    );
    if (path)
      assert.equal(page.url(), origin + canonical, how + " " + place.name);
    const before = shown[start - 1];
    let left = !before;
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
          (mark && mark !== expectedMark))
      );
    });
    const last = shown.at(-1);
    const frames = (
      await page.evaluate(() => (window as unknown as Shown).frames)
    ).filter((frame) => frame !== `announced ${expectedMark}`);
    const current = await page.evaluate(() =>
      [
        ...document.querySelectorAll<HTMLElement>(
          innerWidth < 900
            ? '.mobile-menu-bar [aria-current="page"]'
            : '.lux-sidebar [aria-current="page"]',
        ),
      ].map((row) => row.innerText.split("\n")[0]),
    );
    const what = `${how} ${place.name} at ${width}`;
    if (process.env.SHOW) console.log(JSON.stringify(shown));
    if (
      start < 0 ||
      faults.length ||
      frames.length ||
      last?.mark !== expectedMark ||
      current.join() !== last?.mark ||
      !place.page.test(last?.page ?? "")
    )
      wrong.push(
        `${what}: ${JSON.stringify({ shown, current, frames: `${frames.length} ${[...new Set(frames)]}` })}`,
      );
    console.log(`${wrong.at(-1)?.startsWith(what) ? "FAIL" : "ok  "} ${what}`);
  };
  const recovery = journey === "recovery";
  const widths = recovery ? [1440, 390] : [journey === "desktop" ? 1440 : 390];
  const release = testMatrix() === "release";
  const blockedFiles = new Set<string>();
  for (const width of widths) {
    const errors: string[] = [];
    const enter = async () => {
      const context = await browser.newContext({
        viewport: { width, height: 844 },
        // Placeholders fade in, and must not do so again.
        reducedMotion: "no-preference",
      });
      await context.route(`${clerk.issuer}/**`, refuseClerk);
      await context.addInitScript(watch);
      const page = await context.newPage();
      page.setDefaultTimeout(30_000);
      page.on("console", (message) => {
        if (/React error|hydrat/i.test(message.text()))
          errors.push(`${page.url()}: ${message.text()}`);
      });
      page.on("pageerror", (error) => {
        // The test keeps Clerk's own code away.
        if (!/failed_to_load_clerk_js/.test(error.message))
          errors.push(`${page.url()}: ${error.message}`);
      });
      const signIn = () =>
        context.addCookies(
          [
            { name: "__client_uat", value: `${Math.floor(Date.now() / 1000)}` },
            { name: "__session", value: token(user) },
          ].map((cookie) => ({ ...cookie, url: origin })),
        );
      return { context, page, signIn };
    };
    // Code that never arrives leaves placeholders, a page or a message. Only
    // the pages without it have errors, and those aren't collected.
    if (recovery) {
      const { context, page, signIn } = await enter();
      await signIn();
      const code = new Set<string>();
      page.on("request", (request) => {
        const { pathname } = new URL(request.url());
        if (/^\/_next\/static\/.*\.js$/.test(pathname)) code.add(pathname);
      });
      await page.goto(`${origin}/#agents`);
      await page
        .getByRole("heading", { name: "Agents", level: 1, exact: true })
        .waitFor();
      await page.waitForLoadState("networkidle");
      assert(code.size > 5, "The page's code was seen");
      // In a release the desktop takes every other file and the phone the rest.
      const files = [...code]
        .sort()
        .filter((file, index) =>
          !release
            ? true
            : width === widths[0]
              ? index % 2 === 0
              : !blockedFiles.has(file),
        );
      for (const file of files) blockedFiles.add(file);
      const count = files.length;
      const next = async () => {
        for (let file; (file = files.pop());) {
          const blocked = await context.newPage();
          await blocked.route(`**${file}*`, (route) => route.abort());
          await blocked.goto(`${origin}/#agents`);
          await blocked.waitForTimeout(2000);
          const { frames, drawn } = await blocked.evaluate(() => {
            const { frames, drawn } = window as unknown as Shown;
            return { frames, drawn };
          });
          if (!drawn || frames.includes("empty")) {
            const what = `${width}: ${drawn ? `${frames.length} empty frames` : "nothing drawn"} without ${file}`;
            wrong.push(what);
            console.log(`FAIL ${what}`);
          }
          await blocked.close();
          console.log(`ok   blocked at ${width} ${file}`);
        }
      };
      await Promise.all([next(), next(), next(), next()]);
      await context.unrouteAll({ behavior: "ignoreErrors" });
      await context.close();
      console.log(
        `ok   ${width}: ${count} of ${code.size} files of code blocked`,
      );
      assert.deepEqual(errors, [], `${width}: hydration`);
      continue;
    }

    /** The server has not answered yet, and something is there already. */
    const waitsWithPlaceholders = (page: Page, what: string) =>
      page
        .waitForFunction(() => (window as unknown as Shown).drawn, undefined, {
          timeout: 1000,
        })
        .catch(() => {
          wrong.push(`${what} at ${width}: empty while the server is slow`);
          console.log(`FAIL ${wrong.at(-1)}`);
        });
    const slowly = async (act: () => Promise<unknown>, time = 400) => {
      const held = await pool.connect();
      await held.query("BEGIN");
      try {
        await held.query("LOCK TABLE lux_records IN ACCESS EXCLUSIVE MODE");
        await act();
        if (time) await new Promise((resolve) => setTimeout(resolve, time));
      } finally {
        await held.query("ROLLBACK");
        held.release();
      }
    };
    // Hold the first document open. The message must work before hydration,
    // even when the page named in the address differs from the server view.
    {
      const { context, page, signIn } = await enter();
      await signIn();
      await slowly(async () => {
        await page.goto(origin + "/#agents", { waitUntil: "commit" });
        await page.locator(".lux-workspace").waitFor();
        assert(await page.locator(".slow-notice").first().isHidden());
        const sample = await page.waitForFunction(
          () => {
            const notice = document.querySelector(".startup-notice");
            if (!notice?.checkVisibility({ visibilityProperty: true })) return;
            const message = notice.querySelector("span")!;
            if (!message.checkVisibility({ visibilityProperty: true })) return;
            const box = notice.getBoundingClientRect();
            const reload = notice.querySelector("a")!.getBoundingClientRect();
            return {
              text: message.textContent,
              left: message.getBoundingClientRect().left - box.left,
              right: box.right - reload.right,
            };
          },
          undefined,
          { timeout: 10000 },
        );
        const insets = (await sample.jsonValue())!;
        assert.equal(insets.text, "This is taking longer than usual.");
        assert.equal(insets.left, insets.right, `Notice spacing at ${width}`);
        // React can intercept clicks while it waits for this document.
        await Promise.all([
          page.waitForRequest((request) => request.isNavigationRequest()),
          page
            .getByRole("link", { name: "Reload", exact: true })
            .click({ noWaitAfter: true }),
        ]);
      }, 0);
      await started(page);
      await page
        .getByRole("heading", { name: "Agents", exact: true })
        .waitFor();
      await page.waitForURL(origin + workspacePath + "/agents");
      await page.locator(".slow-notice").waitFor({ state: "hidden" });
      await context.unrouteAll({ behavior: "ignoreErrors" });
      await context.close();
      console.log(`ok   slow notice at ${width}`);
    }

    // A fast sign-in can replace the frame before its first animation starts.
    // Freeze only that frame at its initial opacity, then hold the real queue.
    {
      const { context, page, signIn } = await enter();
      await page.goto(origin + "/sign-in");
      await page.waitForFunction(() => "next" in window);
      await signIn();
      await page.addStyleTag({
        content: `
        :root { --waited: 0 !important }
        main[aria-busy] .pending { opacity: 0 !important }
      `,
      });
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      await context.route("**/api/findings/search", async (route) => {
        await held;
        await route.continue();
      });
      try {
        await slowly(async () => {
          await page.evaluate(() =>
            (window as unknown as NextWindow).next.router.push("/"),
          );
          await page
            .locator("main[aria-busy] .pending")
            .first()
            .waitFor({ state: "attached" });
        }, 0);
        await page.locator(".lux-workspace:not(.starting)").waitFor();
        // React can replace the list between resolving a locator and reading
        // its style. Take the first sample while the list is still attached.
        const sample = await page.waitForFunction(() => {
          const rows = document.querySelector(
            "main:not([aria-busy]) .finding-list.pending",
          );
          if (rows) return { delay: getComputedStyle(rows).animationDelay };
        });
        assert.equal(
          (await sample.jsonValue())!.delay,
          "0.15s",
          "The first rows should still wait before appearing",
        );
      } finally {
        release();
        await context.unrouteAll({ behavior: "ignoreErrors" });
        await context.close();
      }
      console.log(`ok   first rows at ${width}`);
    }
    for (const [index, place] of places.entries()) {
      // In a release the desktop takes every other place and the phone the rest.
      if (release && index % 2 === (width === 1440 ? 1 : 0)) continue;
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
        await waitsWithPlaceholders(page, "after sign-in");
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
        // The frame can't name the project yet, but the open row is not Findings.
        if (width === 1440 && place.mark === "Shop")
          await page.locator("#findings-nav:not([data-active])").waitFor();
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
      await slowly(
        async () => {
          await page.goto(origin + place.address, { waitUntil: "commit" });
          await waitsWithPlaceholders(page, place.name);
        },
        // Long enough for the loading frame's own code to start.
        ["Agents", "a project's findings"].includes(place.name)
          ? 5000
          : undefined,
      );
      await check(page, "opened,", place);
      // It opens the findings, so the server's page is right and stays visible.
      if (place.name === "an unknown name")
        assert.equal(await page.locator("html[data-elsewhere]").count(), 0);
      await page.reload();
      await check(page, "reloaded,", place);

      if (place.name === "a project's findings") {
        // Code the page asks for later comes after its data.
        const html = await page.evaluate(async () =>
          (await fetch(window.location.pathname)).text(),
        );
        await page.route("**/_next/static/**/*.js*", async (route) => {
          const file = new URL(route.request().url()).pathname;
          if (!html.includes(file))
            await new Promise((resolve) => setTimeout(resolve, 1000));
          await route.fallback();
        });
        await page.goto("about:blank");
        await page.goto(origin + place.address);
        await check(page, "opened with late code,", place);
        const bar = await page.evaluate(() => (window as unknown as Shown).bar);
        const title = await page
          .locator(".finding-list-title a")
          .first()
          .evaluate((element) => element.getBoundingClientRect().left);
        if (!bar || Math.abs(bar.left - title) > 1 || bar.width < 100)
          wrong.push(
            `Placeholder titles at ${width}: ${JSON.stringify({ bar, title })}`,
          );
      }
      await context.unrouteAll({ behavior: "ignoreErrors" });
      await context.close();
    }

    assert.deepEqual(errors, [], `${width}: page errors`);

    // Once the dashboard is there, a refresh keeps it.
    const { context, page, signIn } = await enter();
    await signIn();
    await page.goto(`${origin}/#findings`);
    await page.locator('[data-inbox-ready="true"]').waitFor();
    await settled(page);
    const list = width === 1440 ? ".finding-inbox-list" : "html";
    const scroll = () =>
      page.locator(list).evaluate((element) => element.scrollTop);
    await page.locator(list).evaluate((element) => element.scrollTo(0, 500));
    await page.keyboard.press("ControlOrMeta+k");
    const field = page.getByRole("combobox", { name: "Search", exact: true });
    assert.equal(await field.getAttribute("placeholder"), "Search Lux");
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
    await context.unrouteAll({ behavior: "ignoreErrors" });
    await context.close();
    assert.deepEqual(errors, [], `${width}: hydration`);
    console.log(`ok   a refresh keeps the page at ${width}`);
  }

  if (recovery) await checkMenu(app, user, workspacePath);
  assert.deepEqual(wrong, [], wrong.join("\n"));
}

async function checkMenu(
  { origin, pool, token }: App,
  user: string,
  workspacePath: string,
) {
  // Before the page's code runs, every row of the menu is drawn as strongly.
  for (const colorScheme of ["light", "dark"] as const) {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 844 },
      colorScheme,
      reducedMotion: "reduce",
    });
    await context.route(`${clerk.issuer}/**`, refuseClerk);
    await context.route("**/_next/static/**/*.js*", (route) => route.abort());
    await context.addCookies(
      [
        { name: "__client_uat", value: `${Math.floor(Date.now() / 1000)}` },
        { name: "__session", value: token(user) },
      ].map((cookie) => ({ ...cookie, url: origin })),
    );
    const page = await context.newPage();
    const blank = await context.newPage();
    // The server replaces the loading frame. Its notice must not restart.
    const held = await pool.connect();
    await held.query("BEGIN");
    try {
      await held.query("LOCK TABLE lux_records IN ACCESS EXCLUSIVE MODE");
      await page.goto(`${origin}/#agents`, { waitUntil: "commit" });
      await page.waitForFunction(
        () => {
          const notice = document.querySelector(".startup-notice");
          if (
            !notice
              ?.querySelector("span")
              ?.checkVisibility({ visibilityProperty: true })
          )
            return false;
          notice.setAttribute("data-first", "");
          return true;
        },
        undefined,
        { timeout: 10000 },
      );
    } finally {
      await held.query("ROLLBACK");
      held.release();
    }
    const replacement = await page.waitForFunction(() => {
      if (document.querySelector(".startup-notice[data-first]")) return;
      return {
        visible: document
          .querySelector(".startup-notice span")
          ?.checkVisibility({ visibilityProperty: true }),
      };
    });
    assert(
      (await replacement.jsonValue())!.visible,
      "The replacement frame shows the notice immediately",
    );
    await page.waitForLoadState("domcontentloaded");
    await settled(page);
    assert.equal(await page.locator(".startup-notice[data-first]").count(), 0);
    assert(
      await page.locator(".startup-notice").isVisible(),
      "The notice stays visible after the server answers",
    );
    // The address names another page, so no row is marked yet.
    // Simulate an error in the server frame before any client script runs.
    const fallback = page.locator(".starting-page");
    assert(await fallback.isVisible());
    const main = page.locator("main.app-main");
    assert(!(await main.isVisible()));
    await main.evaluate((element) => {
      const error = document.createElement("div");
      error.className = "load-failure";
      error.textContent = "Request failed";
      element.append(error);
    });
    assert(await main.locator(".load-failure").isVisible());
    assert(!(await fallback.isVisible()));
    await main.locator(".load-failure").evaluate((error) => error.remove());
    assert(await fallback.isVisible());
    assert(!(await main.isVisible()));
    const strengths: Record<string, number> = {};
    for (const name of ["Findings", "Agents", "Reviews", "Runs"]) {
      const picture = await page
        .locator(".lux-sidebar")
        .getByRole("link", { name, exact: true })
        .screenshot();
      // The largest difference from the row's own background.
      strengths[name] = await blank.evaluate(
        async (source) => {
          const image = new Image();
          image.src = source;
          await image.decode();
          const canvas = document.createElement("canvas");
          canvas.width = image.width;
          canvas.height = image.height;
          const context = canvas.getContext("2d")!;
          context.drawImage(image, 0, 0);
          const { data } = context.getImageData(
            0,
            0,
            image.width,
            image.height,
          );
          const middle = (image.height >> 1) * image.width * 4 + 8;
          let most = 0;
          for (let at = 0; at < data.length; at += 4)
            most = Math.max(most, Math.abs(data[at]! - data[middle]!));
          return most;
        },
        `data:image/png;base64,${picture.toString("base64")}`,
      );
    }
    // The external scripts are all blocked. Recovery must still be possible.
    const reload = page.getByRole("link", { name: "Reload", exact: true });
    await reload.waitFor({ timeout: 10000 });
    await context.unroute("**/_next/static/**/*.js*");
    const activate = (control: typeof reload) =>
      colorScheme === "light" ? control.click() : control.press("Enter");
    await Promise.all([
      page.waitForEvent("domcontentloaded"),
      activate(reload),
    ]);
    await page.getByRole("heading", { name: "Agents", exact: true }).waitFor();
    await page.waitForURL(origin + workspacePath + "/agents");

    // A server error must also be recoverable without any page scripts.
    await context.route("**/_next/static/**/*.js*", (route) => route.abort());
    await context.addCookies([
      { name: "lux_workspace", value: "missing", url: origin },
    ]);
    // A readable workspace path wins over the cookie. Use the original
    // cookie-based entry to exercise a missing workspace before scripts start.
    await page.goto(origin + "/#agents");
    await page.reload();
    await settled(page);
    await page
      .locator(".load-failure")
      .getByText("Workspace not found.", { exact: true })
      .waitFor();
    assert(await page.locator(".starting-page").isHidden());
    await context.clearCookies({ name: "lux_workspace" });
    const retry = page.getByRole("button", {
      name: "Try again",
      exact: true,
    });
    await Promise.all([page.waitForEvent("domcontentloaded"), activate(retry)]);
    await settled(page);
    assert.equal(new URL(page.url()).hash, "#agents");
    assert.equal(await page.locator(".load-failure").count(), 0);
    assert(await page.locator(".starting-page").isVisible());
    const all = Object.values(strengths);
    assert(
      Math.min(...all) > 50 && Math.max(...all) - Math.min(...all) <= 8,
      `Rows while the page starts, ${colorScheme}: ${JSON.stringify(strengths)}`,
    );
    await context.unrouteAll({ behavior: "ignoreErrors" });
    await context.close();
    console.log(`ok   the menu while the page starts, ${colorScheme}`);
  }
}

// A direct run exercises the same isolated journeys as the release shards.
try {
  for (const journey of caseValues("journey", signInJourneys)) {
    const start = performance.now();
    if (journey === "forms") await ownerRedirects();
    const app = await createHostedHTTPFixture({ LUX_RUNTIME: "local" });
    try {
      if (journey === "forms") await forms(app);
      else await dashboard(app, journey);
    } finally {
      await app.close();
    }
    console.log(
      `Sign-in ${journey} took ${Math.round(performance.now() - start)} ms`,
    );
  }
} finally {
  await browser.close();
  await database?.close();
}
