// Failure cases: after signing in, Back to the sign-in page and Forward leave
// the form on screen over the dashboard's address, also when Forward comes
// before the page's scripts have run; the same after signing out;
// the refresh Clerk asks for after signing in takes the dashboard's address
// back to "/", so a reload loses the page and its filters.
// Uses the production Next server and PostgreSQL. A server with its own
// accounts signs in for real. Clerk's own form needs Clerk, so the test takes
// the same steps through Next's router that Clerk's library takes.
import assert from "node:assert/strict";
import { FINDINGS_PAGE } from "../web/finding-list-page.ts";
import { dashboardDocument } from "./dashboard-document.ts";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes, randomUUID } from "node:crypto";
import { digest } from "../src/secrets.ts";
import { chromium, type Page } from "playwright";
import { clerkBuildFixture } from "./clerk-build-fixture.ts";
import { homepageSignIn } from "./homepage-sign-in.ts";
import { createHostedHTTPFixture } from "./hosted-http-fixture.ts";
import { performanceDatabase } from "./performance-database.ts";

type NextWindow = Window & {
  next: { router: { push(url: string): void; refresh(): void } };
};
const email = "owner@example.test";
const password = "a long enough password";
const heading = (page: Page, name: string) =>
  page.getByRole("heading", { name, level: 1, exact: true });
const form = (page: Page) => page.getByLabel("Email", { exact: true });

/** The dashboard, on Findings, with the address the list has written. */
const onFindings = async (page: Page) => {
  await page.waitForURL(/\/personal-[a-f0-9]+\/findings$/);
  await page.locator(".lux-sidebar, .mobile-topbar").first().waitFor();
};
/** A filter, then Runs; and that a reload keeps the page. */
const lookAround = async (page: Page) => {
  await page.evaluate(() => {
    window.location.hash = "findings?severity=high&snooze=all";
  });
  await page.waitForURL(/severity=high/);
  await page.waitForTimeout(1500);
  assert.match(page.url(), /\/personal-[a-f0-9]+\/findings\?.*severity=high/);
  await page.evaluate(() => {
    window.location.hash = "runs";
  });
  await heading(page, "Runs").waitFor();
  await page.waitForTimeout(500);
  assert.match(page.url(), /\/personal-[a-f0-9]+\/runs$/);
};
// Playwright can return from a same-document Back before Next has handled
// the traversal. Wait for the new entry and a paint before pressing again.
const stepBack = async (page: Page) => {
  const entry = () =>
    (window as Window & { navigation: { currentEntry: { key: string } } })
      .navigation.currentEntry.key;
  const before = await page.evaluate(entry);
  await page.goBack();
  await page.waitForFunction(
    (key) =>
      (window as Window & { navigation: { currentEntry: { key: string } } })
        .navigation.currentEntry.key !== key,
    before,
  );
  const address = await page.evaluate(async () => {
    await new Promise<void>((done) =>
      requestAnimationFrame(() => requestAnimationFrame(() => done())),
    );
    return location.href;
  });
  console.log("Back", address);
  return new URL(address);
};
/** Back until the page before the dashboard. */
const backTo = async (page: Page, path: string) => {
  console.log(
    "Before Back",
    await page.evaluate(() =>
      (
        window as Window & { navigation: { entries(): { url: string }[] } }
      ).navigation
        .entries()
        .map((entry) => entry.url),
    ),
  );
  for (let step = 0; step < 8; step++) {
    if ((await stepBack(page)).pathname === path) return;
  }
  assert.fail(`Back never reached ${path}, but ${page.url()}`);
};

// Deliver Back as the filtered list arrives, before its effects have run.
// That earlier render must not count the restored filters as a human edit.
async function backDuringListUpdate(page: Page) {
  await page.addInitScript(() => {
    window.addEventListener(
      "popstate",
      function holdBack(event) {
        if (
          !document.querySelector(".finding-inbox") ||
          !location.pathname.endsWith("/findings") ||
          location.search ||
          location.hash
        )
          return;
        window.removeEventListener("popstate", holdBack, true);
        event.stopImmediatePropagation();
        const inbox = document.querySelector(".finding-inbox")!;
        const set = inbox.setAttribute;
        inbox.setAttribute = (name, value) => {
          set.call(inbox, name, value);
          if (name !== "data-inbox-ready") return;
          inbox.setAttribute = set;
          document.documentElement.setAttribute(
            "data-restored-during-update",
            "true",
          );
          window.dispatchEvent(
            new PopStateEvent("popstate", { state: event.state }),
          );
        };
      },
      { capture: true },
    );
  });
  // Back can beat the workspace switcher after a reload. The server already
  // supplied the current workspace, so both list requests must still work.
  const workspaces = "**/api/workspaces";
  let resume = () => {};
  const waiting = new Promise<void>((resolve) => (resume = resolve));
  await page.route(workspaces, async (route) => {
    await waiting;
    await route.continue();
  });
  await page.reload();
  await heading(page, "Runs").waitFor();
  const path = "**/api/findings/search";
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(path, async (route) => {
    const { severity, pageSize } = route.request().postDataJSON();
    if (pageSize === FINDINGS_PAGE && severity === "high") await held;
    await route.continue();
  });
  try {
    const filtered = page.waitForRequest(
      (request) =>
        request.url().endsWith("/api/findings/search") &&
        request.postDataJSON().pageSize === FINDINGS_PAGE &&
        request.postDataJSON().severity === "high",
    );
    await stepBack(page);
    await filtered;
    const restored = page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/findings/search") &&
        response.request().postDataJSON().pageSize === FINDINGS_PAGE &&
        !response.request().postDataJSON().severity,
    );
    await stepBack(page);
    release();
    await restored;
    assert.match(page.url(), /\/personal-[a-f0-9]+\/findings$/);
    await page.locator('html[data-restored-during-update="true"]').waitFor();
    await page.getByRole("button", { name: /^Filter and view/ }).click();
    await page.getByRole("menuitemcheckbox", { name: "Unread only" }).click();
    await page.waitForURL(/unreadOnly=true/);
    assert.ok(!page.url().includes("severity=high"));
    // Checkboxes keep the menu open while the list updates.
    await page.getByRole("menuitemcheckbox", { name: "Unread only" }).click();
    await page.waitForURL(/\/findings$/);
  } finally {
    release();
    resume();
    await page.unroute(workspaces);
    await page.unroute(path);
  }
}

// The sign-in form is on screen before the page's scripts run. Forward leads to
// the dashboard then too, and also when its own page takes a while.
async function forwardEarly(page: Page) {
  // The dashboard writes the address of Findings itself, so Next ignores it.
  await page.reload();
  await heading(page, "Runs").waitFor();
  const signInIsNext = () => {
    const { navigation } = window as unknown as {
      navigation: {
        currentEntry: { index: number };
        entries(): { url: string }[];
      };
    };
    const before = navigation.entries()[navigation.currentEntry.index - 1]!;
    return new URL(before.url).pathname === "/sign-in";
  };
  while (!(await page.evaluate(signInIsNext))) await stepBack(page);
  const { pathname, search } = new URL(page.url());
  assert.match(pathname, /\/findings$/);
  assert.equal(await page.evaluate(() => history.state), null);

  const scripts = "**/_next/static/**/*.js*";
  const next = (url: URL) => url.pathname + url.search === pathname + search;
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let arrive = () => {};
  const late = new Promise<void>((resolve) => (arrive = resolve));
  await page.route(scripts, async (route) => {
    await held;
    await route.continue().catch(() => {});
  });
  await page.route(next, async (route) => {
    await late;
    await route.continue();
  });
  try {
    await page.evaluate(() => history.back());
    await page.waitForURL("**/sign-in", { waitUntil: "commit" });
    await heading(page, "Sign in to Lux").waitFor();
    assert.equal(await page.evaluate(() => "next" in window), false);
    const asked = page.waitForRequest(
      (request) =>
        request.isNavigationRequest() && next(new URL(request.url())),
    );
    await page.evaluate(() => history.forward());
    await asked;
    // The scripts of the page being left still start before the next arrives.
    release();
    await page.waitForTimeout(500);
    arrive();
    await page.locator(".lux-sidebar, .mobile-topbar").first().waitFor();
    assert.ok(next(new URL(page.url())), page.url());
  } finally {
    release();
    arrive();
    await page.unroute(scripts);
    await page.unroute(next);
  }
}

const database = await performanceDatabase();
process.env.LUX_TEST_DATABASE_URL = database.url;
const browser = await chromium.launch();
let delivered = "";
const mail = createServer(async (request, response) => {
  let body = "";
  for await (const chunk of request) body += chunk;
  delivered = JSON.parse(body).text.match(/\b[0-9a-f]{48}\b/)?.[0] ?? "";
  response.writeHead(200).end("{}");
});
await new Promise<void>((resolve) => mail.listen(0, "127.0.0.1", resolve));
try {
  const local = await createHostedHTTPFixture({
    LUX_RUNTIME: "local",
    LUX_IDENTITY: "local",
    LUX_OWNER_EMAIL: email,
    LUX_OWNER_PASSWORD: password,
    RESEND_API_KEY: "fixture",
    LUX_EMAIL_FROM: "Lux <mail@example.test>",
    EMAIL_API_URL: `http://127.0.0.1:${(mail.address() as AddressInfo).port}`,
  });
  try {
    for (const width of [1440, 390]) {
      const context = await browser.newContext({
        viewport: { width, height: 844 },
        reducedMotion: "reduce",
      });
      const page = await context.newPage();
      page.setDefaultTimeout(15_000);
      await page.goto(`${local.origin}/sign-in`);
      const signedIn = dashboardDocument(page);
      await form(page).fill(email);
      await page.getByLabel("Password", { exact: true }).fill(password);
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await onFindings(page);
      await signedIn();
      await lookAround(page);

      await backTo(page, "/sign-in");
      await form(page).waitFor();
      await page.goForward();
      await form(page).waitFor({ state: "detached" });
      await onFindings(page);
      await heading(page, "Findings").waitFor();
      await lookAround(page);

      // Signed out, Back asks to sign in again instead of showing the old form
      // under the dashboard's address.
      if (width === 1440) {
        await page.locator(".lux-sidebar .workspace-switcher").click();
        await page.getByRole("menuitem", { name: "Log out" }).click();
        await page.waitForURL("**/sign-in");
        await form(page).waitFor();
        await stepBack(page);
        await page.waitForURL(/\/sign-in/);
        await form(page).waitFor();
      }
      await context.close();
      console.log(`ok   own accounts ${width}`);
    }

    // Chromium automation disables its back-forward cache by default.
    // Trigger the event that a browser sends when restoring the form.
    const restored = await browser.newPage();
    const signIn = local.origin + "/sign-in";
    await restored.goto(signIn);
    await form(restored).fill(email);
    await restored
      .getByLabel("Password", { exact: true })
      .fill("wrong password");
    await restored
      .getByRole("button", { name: "Sign in", exact: true })
      .click();
    const refusal = restored
      .getByRole("alert")
      .filter({ hasText: "That email and password don't match." });
    await refusal.waitFor();
    await Promise.all([
      restored.waitForEvent("load"),
      restored.evaluate(() => {
        window.dispatchEvent(
          new PageTransitionEvent("pageshow", { persisted: true }),
        );
      }),
    ]);
    assert.equal(restored.url(), signIn);
    assert.ok(
      await restored
        .getByRole("button", { name: "Sign in", exact: true })
        .isEnabled(),
    );
    assert.equal(await refusal.count(), 0);
    await restored.close();

    const workspace = `workspace:${randomUUID()}`;
    await local.pool.query(
      "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Harbor','local:owner')",
      [workspace],
    );
    await local.pool.query(
      "INSERT INTO lux_workspace_members(id,owner,actor,email,role) VALUES($1,$2,'local:owner',$3,'admin')",
      [randomUUID(), workspace, email],
    );
    for (const outcome of ["created", "retry"]) {
      const address = `${outcome}@example.test`;
      const invitation = randomBytes(32).toString("base64url");
      await local.pool.query(
        "INSERT INTO lux_workspace_invitations(id,owner,email,token_hash,created_by,expires_at,role) VALUES($1,$2,$3,$4,'local:owner',now()+interval '1 day','viewer')",
        [randomUUID(), workspace, address, digest(invitation)],
      );
      const destination = `/?workspaceInvite=${invitation}`;
      const page = await browser.newPage();
      page.setDefaultTimeout(15_000);
      const code = page.getByLabel("Code", { exact: true });
      const submit = page.getByRole("button", {
        name: "Create account",
        exact: true,
      });
      const create = async (value: string) => {
        await code.fill(value);
        await page.getByLabel("Password", { exact: true }).fill(password);
        await submit.click();
      };
      try {
        delivered = "";
        const signUp =
          local.origin +
          "/sign-up?redirect_url=" +
          encodeURIComponent(destination);
        await page.goto(signUp);
        await page.getByRole("button", { name: "Email me a code" }).click();
        await code.waitFor();
        assert.ok(delivered);
        if (outcome === "retry") {
          await create("incorrect");
          await page.getByText(/That code doesn't work/).waitFor();
          const invalid = page.locator('input[aria-invalid="true"]:focus');
          await invalid.and(code).waitFor();
          assert.equal(await code.inputValue(), "incorrect");
          const secret = page.getByLabel("Password", { exact: true });
          assert.equal(await secret.getAttribute("aria-invalid"), null);
          await secret.fill("short");
          await submit.click();
          await invalid.and(secret).waitFor();
          assert.equal(await code.getAttribute("aria-invalid"), null);
          assert.equal(await code.inputValue(), "incorrect");
          await page.goto(signIn);
          await form(page).waitFor();
        } else {
          await create(delivered);
          await page.waitForURL(local.origin + destination);
        }
        await page.goBack();
        await page.locator("h1:visible").first().waitFor();
        if (outcome === "retry") {
          await create(delivered);
          await page.waitForURL(local.origin + destination);
        } else if (new URL(page.url()).pathname === "/sign-up") {
          await heading(page, "Create your account").waitFor();
          await code.waitFor();
          assert.ok(!(await code.inputValue()), "Back restored a used code");
          assert.ok(await code.isEditable());
          assert.ok(await submit.isEnabled());
        } else {
          await onFindings(page);
        }
        assert.equal(
          (
            await local.pool.query(
              "SELECT 1 FROM lux_local_people WHERE email=$1 AND email_verified",
              [address],
            )
          ).rowCount,
          1,
        );
        if (outcome === "created") {
          // The invitation is still open, but the address now has an account.
          await page.context().clearCookies();
          await page.goto(signUp);
          await page.getByRole("button", { name: "Email me a code" }).click();
          await page.getByText(/This email has an account/).waitFor();
          await form(page)
            .and(page.locator('input[aria-invalid="true"]:focus'))
            .waitFor();
        }
        console.log("ok   Back after account", outcome);
      } catch (error) {
        const url = new URL(page.url());
        const title = await page
          .locator("h1:visible, h2:visible")
          .first()
          .innerText({ timeout: 1000 })
          .catch(() => "(no heading)");
        console.error("Back", outcome, url.origin + url.pathname, title);
        throw error;
      } finally {
        await page.close();
      }
    }

    const person = randomUUID();
    const token = randomUUID();
    await local.pool.query(
      "INSERT INTO lux_local_people(id,email,sign_in_revision) VALUES($1,'member@example.test',gen_random_uuid())",
      [person],
    );
    await local.pool.query(
      "INSERT INTO lux_local_password_resets(id,person_id,token_hash,expires_at) VALUES(gen_random_uuid(),$1,$2,now()+interval '1 hour')",
      [person, digest(token)],
    );
    const reset = await browser.newPage();
    const url = local.origin + "/reset-password?token=" + token;
    const expired = "This reset link has expired or was already used.";
    const states: string[] = [];
    reset.on("console", (message) => {
      if (message.text().startsWith("reset-form:")) states.push(message.text());
    });
    await reset.addInitScript((expired) => {
      if (location.pathname !== "/reset-password") return;
      let saving = false;
      new MutationObserver(() => {
        const button = document.querySelector('button[aria-busy="true"]');
        if (document.body?.innerText.includes(expired))
          console.log("reset-form:expired");
        if (button?.textContent?.includes("Saving…")) {
          if (!saving) console.log("reset-form:saving");
          saving = true;
        } else if (saving) console.log("reset-form:missing");
      }).observe(document, {
        childList: true,
        subtree: true,
        attributes: true,
        characterData: true,
      });
    }, expired);
    await reset.goto(url);
    await reset.getByLabel("New password").fill(password);
    // Let the cookie update render while the dashboard document is in flight.
    await reset.route(local.origin + "/", async (route) => {
      if (route.request().isNavigationRequest())
        await new Promise((resolve) => setTimeout(resolve, 500));
      await route.continue();
    });
    await reset.getByRole("button", { name: "Save password" }).click();
    await onFindings(reset);
    assert.deepEqual(states, ["reset-form:saving"]);
    await reset.goto(url);
    await reset.getByText(expired).waitFor();
    await reset.close();

    // Switching accounts from a workspace invitation should take the invited
    // person straight back to Join, even if the link had other parameters.
    const invitation = randomBytes(32).toString("base64url");
    await local.pool.query(
      "INSERT INTO lux_workspace_invitations(id,owner,email,token_hash,created_by,expires_at,role) VALUES(gen_random_uuid(),$1,'member@example.test',$2,'local:owner',now()+interval '1 day','operator')",
      [workspace, digest(invitation)],
    );
    const destination = "/?workspaceInvite=" + invitation;
    const join = await browser.newPage();
    const signInto = async (address: string) => {
      await form(join).fill(address);
      await join.getByLabel("Password", { exact: true }).fill(password);
      await join.getByRole("button", { name: "Sign in", exact: true }).click();
    };
    await join.goto(signIn);
    await signInto(email);
    await onFindings(join);
    await join.goto(local.origin + destination + "&tracking=sample");
    await join.getByRole("button", { name: "Use another account" }).click();
    await form(join).waitFor();
    assert.equal(
      new URL(join.url()).searchParams.get("redirect_url"),
      destination,
    );
    await signInto("member@example.test");
    await join
      .getByRole("button", { name: "Join Harbor", exact: true })
      .waitFor();
    await join.close();
  } finally {
    await local.close();
  }

  const hosted = await createHostedHTTPFixture({ LUX_RUNTIME: "local" });
  try {
    const clerk = clerkBuildFixture();
    // Hold Clerk's navigation until the dashboard has handled a rejected
    // workspace read. A deliberate logout must win in either order.
    const redirected: string[] = [];
    for (const width of [1440, 390]) {
      for (const timing of [
        "before",
        "during",
        "expired",
        "gone",
        "switch",
        "switch-gone",
      ]) {
        const context = await browser.newContext({
          viewport: { width, height: 844 },
          reducedMotion: "reduce",
        });
        const deadline = setTimeout(() => void context.close(), 30_000);
        try {
          console.log("Workspace read", timing, width);
          const { origin } = hosted;
          await context.addCookies([
            {
              name: "__client_uat",
              value: String(Math.floor(Date.now() / 1000)),
              url: origin,
            },
            {
              name: "__session",
              value: hosted.token(`user_token_email_${randomUUID()}`),
              url: origin,
            },
          ]);
          const switching = timing.startsWith("switch");
          await context.addInitScript((switching) => {
            if (location.pathname !== "/") return;
            const resources = {
              client: {
                signIn: {},
                signUp: {},
                get sessions() {
                  return document.body?.hasAttribute("data-signed-out")
                    ? []
                    : [{}];
                },
                activeSessions: [],
              },
              session: null,
              user: switching
                ? {
                    primaryEmailAddress: {
                      emailAddress: "sample@example.test",
                    },
                  }
                : null,
              organization: null,
            };
            Object.assign(window, {
              Clerk: {
                ...resources,
                __internal_lastEmittedResources: resources,
                version: "6.0.0",
                get loaded() {
                  return !document.body?.hasAttribute("data-clerk-loading");
                },
                get status(): string {
                  return this.loaded ? "ready" : "loading";
                },
                addListener(listener: (value: typeof resources) => void) {
                  listener(resources);
                  return () => {};
                },
                on(
                  event: string,
                  listener: (status: string) => void,
                  options?: { notify: boolean },
                ) {
                  if (event !== "status") return;
                  if (options?.notify) listener(this.status);
                  if (!this.loaded)
                    window.addEventListener(
                      "clerk-ready",
                      () => listener("ready"),
                      { once: true },
                    );
                },
                off() {},
                async signOut(options?: { redirectUrl?: string }) {
                  const failure = document.body.dataset.failure;
                  delete document.body.dataset.failure;
                  if (failure === "reject") throw new Error("Logout failed.");
                  if (document.body.dataset.logout)
                    throw new Error("Duplicate logout");
                  document.body.dataset.logout = "started";
                  await new Promise<void>((resolve) =>
                    window.addEventListener("finish-logout", () => resolve(), {
                      once: true,
                    }),
                  );
                  location.assign(options?.redirectUrl ?? "/");
                },
              },
            });
          }, switching);
          await context.route(`${clerk.issuer}/**`, (route) =>
            route.fulfill({
              contentType: "text/javascript",
              headers: { "access-control-allow-origin": "*" },
              body: "",
            }),
          );
          const page = await context.newPage();
          page.setDefaultTimeout(10_000);
          if (switching) {
            const invitation = randomBytes(32).toString("base64url");
            const destination = "/?workspaceInvite=" + invitation;
            await page.route(
              "**/api/workspace/invitations/preview",
              async (route) => {
                assert.equal(route.request().postDataJSON().token, invitation);
                await route.fulfill({
                  json: {
                    workspaceName: "Harbor",
                    email: "member@example.test",
                    invitedBy: null,
                    status: "pending",
                    role: "operator",
                    emailMatches: !new URL(page.url()).searchParams.has(
                      "tracking",
                    ),
                  },
                });
              },
            );
            await page.goto(origin + destination + "&tracking=sample");
            const change = page.getByRole("button", {
              name: "Use another account",
            });
            await change.waitFor();
            await context.clearCookies();
            if (timing === "switch-gone")
              await page.evaluate(() => {
                document.body.dataset.signedOut = "";
              });
            await change.click();
            if (timing === "switch") {
              await page.locator("body[data-logout]").waitFor();
              await page.evaluate(() =>
                window.dispatchEvent(new Event("finish-logout")),
              );
            }
            await page.waitForURL(
              (u) => !u.searchParams.has("workspaceInvite"),
            );
            const login = new URL(page.url());
            assert.equal(login.pathname, "/sign-in");
            assert(!login.href.includes(invitation));
            const back = login.searchParams.get("redirect_url");
            assert(back && !back.includes("tracking"));
            if (width === 390) {
              const signup = page
                .getByRole("link", { name: "Sign up", exact: true })
                .first();
              assert.equal(
                new URL(
                  (await signup.getAttribute("href"))!,
                  origin,
                ).searchParams.get("redirect_url"),
                back,
              );
            }
            await context.addCookies([
              {
                name: "__client_uat",
                value: String(Math.floor(Date.now() / 1000)),
                url: origin,
              },
              {
                name: "__session",
                value: hosted.token(`user_token_email_${randomUUID()}`),
                url: origin,
              },
            ]);
            await page.goto(origin + back, { waitUntil: "commit" });
            await page
              .getByRole("button", { name: "Join Harbor", exact: true })
              .waitFor();
            assert.equal(
              new URL(page.url()).search,
              new URL(destination, origin).search,
            );
            // The same return address cannot reopen the invitation.
            await page.goto(origin + back);
            await heading(page, "Findings").waitFor();
            assert(!new URL(page.url()).searchParams.has("workspaceInvite"));
            continue;
          }
          await page.goto(origin + "/#findings");
          await onFindings(page);
          const menu = page.locator(
            width === 1440
              ? ".lux-sidebar .workspace-switcher:enabled"
              : ".mobile-topbar .workspace-switcher:enabled",
          );
          await menu.waitFor();
          await page.waitForLoadState("networkidle");
          const logout = async () => {
            await menu.click();
            await page.getByRole("menuitem", { name: "Log out" }).click();
          };
          if (timing === "gone") {
            // Another tab has removed the last session. Clerk would resolve
            // without a redirect, so this page must open the homepage itself.
            await context.clearCookies();
            await page.evaluate(() => {
              document.body.dataset.signedOut = "";
            });
            await logout();
            await page.waitForURL(origin + "/");
            await homepageSignIn(page);
            continue;
          }
          if (timing === "expired") {
            await page.evaluate(() => {
              location.hash = "findings?severity=high&snooze=all&search=cart";
            });
            await page.waitForURL(
              /\/findings\?severity=high&snooze=all#\?search=cart$/,
            );
          }
          const returnTo = new URL(page.url());
          assert.match(returnTo.pathname, /^\/personal-[a-f0-9]+\/findings$/);
          // Hold the data response in this document. Navigating away discards
          // the wait without leaving a network route for Playwright to finish.
          const refresh = async () => {
            await page.evaluate(() => {
              const send = window.fetch;
              window.fetch = async (input, init) => {
                if (!String(input).startsWith("/api/state"))
                  return send(input, init);
                window.fetch = send;
                document.body.dataset.read = "started";
                await new Promise<void>((resolve) =>
                  window.addEventListener("reject-read", () => resolve(), {
                    once: true,
                  }),
                );
                return Response.json({}, { status: 401 });
              };
              document.dispatchEvent(new Event("visibilitychange"));
            });
            await page.locator("body[data-read]").waitFor();
          };
          if (timing !== "during") await refresh();
          if (timing === "during" && width === 1440) {
            await page.evaluate(() => {
              document.body.dataset.failure = "reject";
            });
            await logout();
            const dialog = page.getByRole("dialog", {
              name: "Could not log out",
            });
            await dialog.getByRole("button", { name: "Try again" }).click();
          } else if (timing === "before") {
            // The dashboard can be interactive before Clerk finishes loading.
            await page.evaluate(() => {
              document.body.dataset.clerkLoading = "";
            });
            await logout();
            assert.equal(await page.getByText("Could not log out").count(), 0);
            assert.equal(await page.locator("body[data-logout]").count(), 0);
            await page.evaluate(() => {
              delete document.body.dataset.clerkLoading;
              window.dispatchEvent(new Event("clerk-ready"));
            });
          } else if (timing !== "expired") await logout();
          if (timing !== "expired")
            await page.locator("body[data-logout]").waitFor();
          if (timing === "during" && width === 390) {
            // A silent provider may still complete. Do not start a second
            // logout or let a late 401 steal the first one's navigation.
            const slow = page.getByRole("dialog", {
              name: "Logging out is taking longer than usual",
            });
            await slow.waitFor({ timeout: 15_000 });
            assert.equal(await slow.getByText("Try again").count(), 0);
            await slow.getByRole("button", { name: "Reload page" }).waitFor();
          }
          await context.clearCookies();
          if (timing === "during") await refresh();
          await page.evaluate(() =>
            window.dispatchEvent(new Event("reject-read")),
          );
          if (timing === "expired") {
            await page
              .getByText("Your session ended", { exact: true })
              .waitFor();
            assert.equal(
              new URL(page.url()).searchParams.get("redirect_url"),
              returnTo.pathname + returnTo.search,
            );
            continue;
          }
          // Give the 401 a full second to start a competing navigation.
          if (
            await page
              .waitForURL(/reason=session-ended/, { timeout: 1000 })
              .then(
                () => true,
                () => false,
              )
          ) {
            redirected.push(`${width} read started ${timing} logout`);
            continue;
          }
          await page.evaluate(() =>
            window.dispatchEvent(new Event("finish-logout")),
          );
          await page.waitForURL(origin + "/");
          await homepageSignIn(page);
        } finally {
          clearTimeout(deadline);
          await context.close();
        }
      }
    }
    assert.deepEqual(redirected, []);

    for (const width of [1440, 390])
      for (const destination of ["/", "/#findings", undefined]) {
        const user = `user_token_email_${randomUUID()}`;
        const context = await browser.newContext({
          viewport: { width, height: 844 },
          reducedMotion: "reduce",
        });
        await context.route(`${clerk.issuer}/**`, (route) => route.abort());
        const page = await context.newPage();
        page.setDefaultTimeout(15_000);
        await page.goto(`${hosted.origin}/sign-in`);
        await page.waitForFunction(() => "next" in window);
        await context.addCookies(
          [
            { name: "__client_uat", value: `${Math.floor(Date.now() / 1000)}` },
            { name: "__session", value: hosted.token(user) },
          ].map((cookie) => ({ ...cookie, url: hosted.origin })),
        );
        // The dashboard can replace / with the list path in the same turn.
        await page.evaluate(
          (path) => (window as unknown as NextWindow).next.router.push(path),
          destination ?? "/",
        );
        await onFindings(page);
        await page.evaluate(() =>
          (window as unknown as NextWindow).next.router.refresh(),
        );
        await onFindings(page);
        if (destination) {
          await page.getByRole("button", { name: /^Filter and view/ }).click();
          await page
            .getByRole("menuitemcheckbox", { name: "Unread only" })
            .click();
          // The filter first goes behind the hash, then into the final address.
          await page.waitForURL(/\/findings\?unreadOnly=true$/);
          const selected = page.url();
          await stepBack(page);
          await page.waitForURL("**/sign-in");
          await heading(page, "Sign in to Lux").waitFor();
          await page.goForward();
          await page.waitForURL(selected);
          await heading(page, "Findings").waitFor();
          assert.equal(page.url(), selected);
          await context.close();
          continue;
        }
        await lookAround(page);
        if (width === 1440) await backDuringListUpdate(page);
        else {
          await page.reload();
          await heading(page, "Runs").waitFor();
        }
        await backTo(page, "/sign-in");
        await heading(page, "Sign in to Lux").waitFor();
        await page.goForward();
        await onFindings(page);
        if (width === 1440) {
          await page.locator(".finding-inbox[data-inbox-ready]").waitFor();
          await page.getByRole("button", { name: /^Filter and view/ }).click();
          await page
            .getByRole("menuitemcheckbox", { name: "Unread only" })
            .click();
          await page.waitForURL(/unreadOnly=true/);
        }
        await lookAround(page);
        // Here the filter left an entry that only the dashboard wrote.
        if (width === 1440) await forwardEarly(page);
        await context.close();
        console.log(`ok   Clerk ${width}`);
      }
  } finally {
    await hosted.close();
  }
} finally {
  mail.close();
  await browser.close();
  await database.close();
}
