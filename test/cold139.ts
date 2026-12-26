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
        if (m.text().includes("MISMATCH") || m.type() === "error")
          console.log("TRACE", width, page.url(), m.text());
      });
      await (
        await context.newCDPSession(page)
      ).send("Emulation.setCPUThrottlingRate", { rate: 4 });
      await page.goto(app.origin + "/" + flow);
      await page.locator("h1").filter({ hasText: /form/ }).waitFor();
      console.log("SEEN", width, flow, i);
      await context.close();
    }),
  );
} finally {
  console.log("TOTAL", errors);
  await browser.close();
  await app.close();
}
if (errors) process.exitCode = 1;
