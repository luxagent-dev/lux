// Failure cases: after signing in, Back to the sign-in page and Forward leave
// the form on screen over the dashboard's address; the same after signing out;
// the refresh Clerk asks for after signing in takes the dashboard's address
// back to "/", so a reload loses the page and its filters.
// Uses the production Next server and PostgreSQL. A server with its own
// accounts signs in for real. Clerk's own form needs Clerk, so the test takes
// the same steps through Next's router that Clerk's library takes.
import assert from "node:assert/strict";
import { dashboardDocument } from "./dashboard-document.ts";
import { randomUUID } from "node:crypto";
import { digest } from "../src/secrets.ts";
import { chromium, type Page } from "playwright";
import { clerkBuildFixture } from "./clerk-build-fixture.ts";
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
  await page.waitForURL(/#findings$/);
  await page.locator(".lux-sidebar, .mobile-topbar").first().waitFor();
};
/** A filter, then Runs; and that a reload keeps the page. */
const lookAround = async (page: Page) => {
  await page.evaluate(() => {
    window.location.hash = "findings?severity=high&snooze=all";
  });
  await page.waitForURL(/severity=high/);
  await page.waitForTimeout(1500);
  assert.match(new URL(page.url()).hash, /^#findings\?.*severity=high/);
  await page.evaluate(() => {
    window.location.hash = "runs";
  });
  await heading(page, "Runs").waitFor();
  await page.waitForTimeout(500);
  assert.equal(new URL(page.url()).hash, "#runs");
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

const database = await performanceDatabase();
process.env.LUX_TEST_DATABASE_URL = database.url;
const browser = await chromium.launch();
try {
  const local = await createHostedHTTPFixture({
    LUX_RUNTIME: "local",
    LUX_IDENTITY: "local",
    LUX_OWNER_EMAIL: email,
    LUX_OWNER_PASSWORD: password,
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
  } finally {
    await local.close();
  }

  const hosted = await createHostedHTTPFixture({ LUX_RUNTIME: "local" });
  try {
    const clerk = clerkBuildFixture();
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
        // Clerk opens the app, and refreshes once it is there.
        await page
          .evaluate(async (path) => {
            const { router } = (window as unknown as NextWindow).next;
            router.push(path);
            while (location.pathname !== "/")
              await new Promise((resolve) => setTimeout(resolve, 1));
            router.refresh();
          }, destination ?? "/")
          // The page may be replaced while this runs.
          .catch(() => undefined);
        await onFindings(page);
        if (destination) {
          await page.getByRole("button", { name: /^Filter and view/ }).click();
          await page
            .getByRole("menuitemcheckbox", { name: "Unread only" })
            .click();
          await page.waitForURL(/unreadOnly=true/);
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
        await page.reload();
        await heading(page, "Runs").waitFor();

        await backTo(page, "/sign-in");
        await heading(page, "Sign in to Lux").waitFor();
        await page.goForward();
        await onFindings(page);
        await lookAround(page);
        await context.close();
        console.log(`ok   Clerk ${width}`);
      }
  } finally {
    await hosted.close();
  }
} finally {
  await browser.close();
  await database.close();
}
