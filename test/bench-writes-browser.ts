// Throwaway: an address set just as the page loads; a moments when the page area is empty.
import { randomUUID } from "node:crypto";
import { chromium, type Page } from "playwright";
import { clerkBuildFixture } from "./clerk-build-fixture.ts";
import { createHostedHTTPFixture } from "./hosted-http-fixture.ts";
const app = await createHostedHTTPFixture(); const email = "owner@example.test", password = "a long enough password"; const own = await createHostedHTTPFixture({ LUX_RUNTIME: "local", LUX_IDENTITY: "local", LUX_OWNER_EMAIL: email, LUX_OWNER_PASSWORD: password });
const say = (...a: unknown[]) => console.log("WRITES", ...a);
const old = process.env.V === "dev";
const now = Date.now();
type F = { t: string; shop: boolean; high: boolean; cart: boolean };
const all: F[] = Array.from({ length: 200 }, (_, i) => { const shop = i % 3 !== 0, high = i % 4 !== 0, cart = i % 5 < 3; return { shop, high, cart, t: `F${String(i).padStart(3, "0")} ${shop ? "Shop" : "Blog"} ${high ? "high" : "low"}${cart ? " cart" : ""}` }; });
const browser = await chromium.launch();
const pids: Record<string, string> = {}, ids: Record<string, string> = {}, runs: Record<string, string> = {};
const seed = async (owner: string, items: { t: string; shop: boolean; high: boolean }[]) => {
  const recs: [string, string, object][] = []; const pid: Record<string, string> = {}, rid: Record<string, string> = {};
  for (const name of ["Shop", "Blog"]) { pid[name] = randomUUID(); pids[owner] = pid[name]!; rid[name] = randomUUID(); runs[owner] = rid[name]!; const project = { name: name + "project", origin: "https://shop.example" };
    recs.push(["project", pid[name]!, project], ["run", rid[name]!, { agentId: randomUUID(), state: "completed", completedAt: new Date(now).toISOString(), snapshot: { agent: { name: "Checkout", projectId: pid[name] }, project: { ...project, id: pid[name] } } }]); }
  items.forEach((f, i) => { const id = randomUUID(), n = f.shop ? "Shop" : "Blog"; ids[owner] ??= id; recs.push(["finding", id, { createdAt: new Date(now - i * 60000).toISOString(), projectId: pid[n], runId: rid[n], title: f.t, severity: f.high ? "high" : "low", status: "confirmed", surface: "https://shop.example/pay", expected: "ok", actual: "bad", steps: "Pay.", basis: "ok", verification: "Reproduced.", evidenceIds: [], fingerprint: id }]); });
  await app.pool.query("INSERT INTO lux_records(owner,kind,id,data) SELECT $1,k,i::uuid,d::jsonb FROM unnest($2::text[],$3::text[],$4::text[]) u(k,i,d)", [owner, recs.map((r) => r[0]), recs.map((r) => r[1]), recs.map((r) => JSON.stringify({ createdAt: new Date(now).toISOString(), ...r[2], id: r[1] }))]);
};

const user = `user_token_email_${randomUUID()}`; await seed(`clerk:${user}`, all.slice(0, 20));
const count: Record<string, number> = {}; const add = (k: string) => { count[k] = (count[k] ?? 0) + 1; };
// A stand-in for Clerk's own code: it only says that it has loaded, and draws a heading.
const standIn = `(() => { const base = { loaded: false, status: "loading", version: "6.0.0", client: { signIn: {}, signUp: {}, sessions: [], activeSessions: [] }, session: null, user: null, organization: null, isSignedIn: false, telemetry: { record() {}, recordLog() {}, isEnabled: false }, async load() { base.loaded = true; base.status = "ready"; }, addListener(f) { f({ client: base.client, session: null, user: null, organization: null }); return () => {}; }, on(n, f, o) { if (o && o.notify) f(base.status); }, off() {}, mountSignIn(n) { n.innerHTML = "<h1>Sign in form</h1>"; }, unmountSignIn(n) { n.innerHTML = ""; } }; window.Clerk = new Proxy(base, { get: (t, k) => k in t ? t[k] : (typeof k === "symbol" || k === "then" || String(k).startsWith("__internal")) ? undefined : () => {} }); })();`;
const uiStandIn = `window.__internal_ClerkUICtor = class {};`;
let visits = 0;
const watchPage = (page: Page, tag: () => string) => {
  const note = (kind: string, text: string) => { if (/failed_to_load_clerk|Failed to load|ERR_FAILED/i.test(text)) return; add(`${/#(4\d\d)|hydrat/i.test(text) ? "HYDRATION" : "other"} ${kind} ${tag()}: ${text.replace(/\s+/g, " ").slice(0, 220)}`); };
  page.on("pageerror", (e) => note("pageerror", e.message)); page.on("console", (m) => { if (m.type() === "error") note("console", m.text()); });
};
const hosted = async (width: number, clerk: "never" | number, slow: boolean, control = false) => {
  const context = await browser.newContext({ viewport: { width, height: 844 } }); let step = "opened";
  const name = `Clerk server ${width}, Clerk code ${clerk === "never" ? "blocked" : `after ${clerk} ms`}${slow ? ", slow processor" : ""}${control ? " CONTROL" : ""}`;
  await context.route(`${clerkBuildFixture().issuer}/**`, async (r) => { const u = r.request().url(); if (clerk === "never" || !/browser\.js/.test(u)) return r.abort(); if (clerk) await new Promise((f) => setTimeout(f, clerk)); return r.fulfill({ contentType: "text/javascript", headers: { "access-control-allow-origin": "*", "cache-control": "max-age=600" }, body: u.includes("/ui") ? uiStandIn : standIn }).catch(() => {}); });
  const page = await context.newPage(); page.setDefaultTimeout(20000); watchPage(page, () => `${name}, ${step}`);
  if (slow) await (await context.newCDPSession(page)).send("Emulation.setCPUThrottlingRate", { rate: 4 });
  if (control) await page.route((u) => u.pathname === "/sign-in", async (r) => { const res = await r.fetch(); await r.fulfill({ response: res, body: (await res.text()).replaceAll(">Sign in to Lux<", ">Changed<") }); });
  const seen = async () => { visits++; await page.waitForLoadState(); await page.waitForTimeout(1500); add(`shown ${name}, ${step}: ${await page.evaluate(() => [...document.querySelectorAll("h1")].map((e) => (e as HTMLElement).innerText).join(" / ").slice(0, 60))} at ${new URL(page.url()).pathname}`); };
  try {
    await page.goto(app.origin + "/sign-in"); await seen();
    if (control) return;
    step = "reloaded"; await page.reload(); await seen();
    step = "after the session ended in the dashboard";
    await context.addCookies([{ name: "__client_uat", value: `${Math.floor(Date.now() / 1000)}`, url: app.origin }, { name: "__session", value: app.token(user), url: app.origin }]);
    await page.goto(app.origin + "/#runs"); await page.waitForTimeout(1200); await context.clearCookies(); await page.goto(app.origin + "/"); await page.waitForLoadState();
    step = "from the front page after a log out"; await page.locator('a[href^="/sign-in"]:visible').first().click(); await page.waitForURL("**/sign-in**"); await seen();
    step = "address of a page after a log out"; await page.goto("about:blank"); await page.goto(app.origin + "/#runs"); await page.waitForURL("**/sign-in**"); await seen();
  } catch (e) { add(`STOPPED ${name}, ${step}: ${(e as Error).message.split("\n")[0]} at ${page.url().slice(-40)}`); } finally { await context.close(); }
};
const local = async (width: number, slow: boolean) => {
  const context = await browser.newContext({ viewport: { width, height: 844 } }); let step = "opened"; const name = `own accounts ${width}${slow ? ", slow processor" : ""}`;
  const page = await context.newPage(); page.setDefaultTimeout(20000); watchPage(page, () => `${name}, ${step}`);
  if (slow) await (await context.newCDPSession(page)).send("Emulation.setCPUThrottlingRate", { rate: 4 });
  const signIn = async () => { await page.getByLabel("Email", { exact: true }).fill(email); await page.getByLabel("Password", { exact: true }).fill(password); await page.getByRole("button", { name: "Sign in", exact: true }).click(); await page.waitForURL((u) => u.pathname === "/"); await page.waitForFunction(() => !!document.querySelector(".lux-workspace") && !document.querySelector(".starting")); await page.waitForTimeout(500); };
  try {
    await page.goto(own.origin + "/sign-in"); visits++; await page.waitForTimeout(800); step = "reloaded"; await page.reload(); visits++; await page.waitForTimeout(800);
    step = "first sign-in"; await signIn();
    step = "log out"; if (width === 1440) await page.locator(".lux-sidebar .workspace-switcher").click(); else await page.locator(".mobile-menu-bar").getByRole("button", { name: "Settings" }).click();
    await page.getByText(/^(Log|Sign) out$/).last().click(); await page.waitForURL("**/sign-in**"); visits++; await page.waitForTimeout(1000);
    step = "sign-in after a log out"; await signIn(); step = "reload after that"; await page.reload(); await page.waitForTimeout(1000); add(`shown ${name}: whole walk finished`);
  } catch (e) { add(`STOPPED ${name}, ${step}: ${(e as Error).message.split("\n")[0]} at ${page.url().slice(-40)}`); } finally { await context.close(); }
};
await hosted(1440, "never", false, true);
visits = 0; const until = Date.now() + 170000;
while (Date.now() < until) { for (const slow of [false, true]) await Promise.all([1440, 390].flatMap((w) => [...(["never", 0, 60, 250, 900] as const).map((c) => hosted(w, c, slow)), local(w, slow)])); }
say(`VISITS ${visits}`); for (const k of Object.keys(count).sort()) say("COUNT", count[k], k);
say("DONE"); await browser.close(); await app.close(); await own.close();
