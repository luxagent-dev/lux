import { chromium } from "playwright";
import { clerkBuildFixture } from "./clerk-build-fixture.ts";
import { createHostedHTTPFixture } from "./hosted-http-fixture.ts";
const standIn = `(() => { const base = { loaded: false, status: "loading", version: "6.0.0", client: { signIn: {}, signUp: {}, sessions: [], activeSessions: [] }, session: null, user: null, organization: null, isSignedIn: false, telemetry: { record() {}, recordLog() {}, isEnabled: false }, async signOut() { await window.logout(); location.assign("/"); }, async load() { base.loaded = true; base.status = "ready"; }, addListener(f) { f({ client: base.client, session: null, user: null, organization: null }); return () => {}; }, on(n, f, o) { if (o && o.notify) f(base.status); }, off() {}, mountSignUp(n) { n.innerHTML = "<h1>Sign up form</h1>"; }, mountSignIn(n) { n.innerHTML = "<h1>Sign in form</h1>"; }, unmountSignIn(n) { n.innerHTML = ""; } }; window.Clerk = new Proxy(base, { get: (t, k) => k in t ? t[k] : (typeof k === "symbol" || k === "then" || String(k).startsWith("__internal")) ? undefined : () => {} }); })();`;
const uiStandIn = `window.__internal_ClerkUICtor = class {};`;
const app = await createHostedHTTPFixture(),
  browser = await chromium.launch({ channel: "chrome" });
let errors = 0;
try {
  for (let round = 0; round < 9; round++)
    await Promise.all(
      Array.from({ length: 12 }, async (_, i) => {
        const width = i % 2 ? 390 : 1440;
        const flow = i % 4 < 2 ? "sign-in" : "sign-up";
        const context = await browser.newContext({
          viewport: { width, height: 844 },
          reducedMotion: "reduce",
        });
        await context.route(clerkBuildFixture().issuer + "/**", (r) =>
          r.fulfill({
            contentType: "text/javascript",
            headers: { "access-control-allow-origin": "*" },
            body: r.request().url().includes("/ui") ? uiStandIn : standIn,
          }),
        );
        const page = await context.newPage();
        page.on("pageerror", (e) => {
          errors++;
          console.log("ERROR", width, page.url(), e.message);
        });
        page.on("console", (m) => {
          if (m.type() === "error" || /hydrat|React error/i.test(m.text())) {
            errors++;
            console.log("TRACE", width, page.url(), m.text());
          }
        });
        await (
          await context.newCDPSession(page)
        ).send("Emulation.setCPUThrottlingRate", { rate: 4 });
        await page.exposeFunction("logout", async () => context.clearCookies());
        await page.goto(app.origin + "/" + flow);
        await page.locator("h1").filter({ hasText: /form/ }).waitFor();
        console.log("SEEN", width, flow, round, i);
        if (round === 0) {
          await page.reload();
          await page.locator("h1").filter({ hasText: /form/ }).waitFor();
          console.log("RELOADED", width, flow, i);
        }
        if (round === 0 && i < 2) {
          await context.addCookies([
            {
              name: "__client_uat",
              value: String(Math.floor(Date.now() / 1000)),
              url: app.origin,
            },
            {
              name: "__session",
              value: app.token("user_token_email_" + crypto.randomUUID()),
              url: app.origin,
            },
          ]);
          await page.goto(app.origin + "/#runs");
          await page.locator(".lux-workspace:not(.starting)").waitFor();
          if (width === 1440)
            await page.locator(".lux-sidebar .workspace-switcher").click();
          else
            await page
              .locator(".mobile-menu-bar")
              .getByRole("button", { name: "Settings" })
              .click();
          await page.getByText("Log out", { exact: true }).last().click();
          await page.waitForURL(app.origin + "/");
          await page.locator('a[href^="/sign-in"]:visible').first().click();
          await page.getByText("Sign in form", { exact: true }).waitFor();
          console.log("LOGOUT", width, "sign-in");
          await page.goto(app.origin + "/sign-up");
          await page.getByText("Sign up form", { exact: true }).waitFor();
          console.log("LOGOUT", width, "sign-up");
        }
        await context.close();
      }),
    );
} finally {
  console.log("TOTAL", errors);
  await browser.close();
  await app.close();
}
if (errors) process.exitCode = 1;
