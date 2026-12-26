import { chromium } from "playwright";
import { clerkBuildFixture } from "./clerk-build-fixture.ts";
import { createHostedHTTPFixture } from "./hosted-http-fixture.ts";
const standIn = `(() => { const base = { loaded: false, status: "loading", version: "6.0.0", client: { signIn: {}, signUp: {}, sessions: [], activeSessions: [] }, session: null, user: null, organization: null, isSignedIn: false, telemetry: { record() {}, recordLog() {}, isEnabled: false }, async load() { base.loaded = true; base.status = "ready"; }, addListener(f) { f({ client: base.client, session: null, user: null, organization: null }); return () => {}; }, on(n, f, o) { if (o && o.notify) f(base.status); }, off() {}, mountSignUp(n) { n.innerHTML = "<h1>Sign up form</h1>"; }, mountSignIn(n) { n.innerHTML = "<h1>Sign in form</h1>"; }, unmountSignIn(n) { n.innerHTML = ""; } }; window.Clerk = new Proxy(base, { get: (t, k) => k in t ? t[k] : (typeof k === "symbol" || k === "then" || String(k).startsWith("__internal")) ? undefined : () => {} }); })();`;
const uiStandIn = `window.__internal_ClerkUICtor = class {};`;
const app = await createHostedHTTPFixture(),
  browser = await chromium.launch({ channel: "chrome" });
let errors = 0;
try {
  await Promise.all(
    [390, 1440].map(async (width) => {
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
        if (m.text().includes("MISMATCH") || m.type() === "error")
          console.log("TRACE", width, page.url(), m.text());
      });
      await (
        await context.newCDPSession(page)
      ).send("Emulation.setCPUThrottlingRate", { rate: 4 });
      const snap = async (name: string) => {
        await page.evaluate(() => document.fonts.ready);
        await page.screenshot({
          path: "pictures/" + width + "-" + name + ".png",
          animations: "disabled",
        });
      };
      await page.goto(app.origin);
      await snap("home");
      for (const flow of ["sign-in", "sign-up"]) {
        const url = app.origin + "/" + flow;
        const hold = "**/_next/static/**/*.js*";
        await page.route(hold, (r) => r.abort());
        await page.goto(url);
        await page.locator(".pending").first().waitFor();
        await snap(flow + "-waiting");
        await page.unroute(hold);
        for (let i = 0; i < 5; i++) {
          if (i === 0) await page.goto(url);
          else await page.reload();
          await page.locator("h1").filter({ hasText: /form/ }).waitFor();
          await page.evaluate(
            () =>
              new Promise<void>((r) =>
                requestAnimationFrame(() => requestAnimationFrame(() => r())),
              ),
          );
          if (!i) await snap(flow + "-ready");
          console.log("SEEN", width, flow, i);
        }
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
