// Throwaway: an address set just as the page loads; a shared queue open while the workspace changes.
import { randomUUID } from "node:crypto";
import { chromium, type Page } from "playwright";
import { clerkBuildFixture } from "./clerk-build-fixture.ts";
import { createHostedHTTPFixture } from "./hosted-http-fixture.ts";
const app = await createHostedHTTPFixture();
const say = (...a: unknown[]) => console.log("WRITES", ...a);
const old = process.env.V === "dev";
const now = Date.now();
type F = { t: string; shop: boolean; high: boolean; cart: boolean };
const all: F[] = Array.from({ length: 200 }, (_, i) => { const shop = i % 3 !== 0, high = i % 4 !== 0, cart = i % 5 < 3; return { shop, high, cart, t: `F${String(i).padStart(3, "0")} ${shop ? "Shop" : "Blog"} ${high ? "high" : "low"}${cart ? " cart" : ""}` }; });
const browser = await chromium.launch();
const seed = async (owner: string, items: { t: string; shop: boolean; high: boolean }[]) => {
  const recs: [string, string, object][] = []; const pid: Record<string, string> = {}, rid: Record<string, string> = {};
  for (const name of ["Shop", "Blog"]) { pid[name] = randomUUID(); rid[name] = randomUUID(); const project = { name: name + "project", origin: "https://shop.example" };
    recs.push(["project", pid[name]!, project], ["run", rid[name]!, { agentId: randomUUID(), state: "completed", completedAt: new Date(now).toISOString(), snapshot: { agent: { name: "Checkout", projectId: pid[name] }, project: { ...project, id: pid[name] } } }]); }
  items.forEach((f, i) => { const id = randomUUID(), n = f.shop ? "Shop" : "Blog"; recs.push(["finding", id, { createdAt: new Date(now - i * 60000).toISOString(), projectId: pid[n], runId: rid[n], title: f.t, severity: f.high ? "high" : "low", status: "confirmed", surface: "https://shop.example/pay", expected: "ok", actual: "bad", steps: "Pay.", basis: "ok", verification: "Reproduced.", evidenceIds: [], fingerprint: id }]); });
  await app.pool.query("INSERT INTO lux_records(owner,kind,id,data) SELECT $1,k,i::uuid,d::jsonb FROM unnest($2::text[],$3::text[],$4::text[]) u(k,i,d)", [owner, recs.map((r) => r[0]), recs.map((r) => r[1]), recs.map((r) => JSON.stringify({ createdAt: new Date(now).toISOString(), ...r[2], id: r[1] }))]);
};
const signIn = async (nav: boolean) => {
  const user = `user_token_email_${randomUUID()}`;
  const context = await browser.newContext({ viewport: { width: 1440, height: 844 }, reducedMotion: "reduce" });
  await context.route(`${clerkBuildFixture().issuer}/**`, (r) => r.abort());
  if (!nav) await context.addInitScript(() => Object.defineProperty(window, "navigation", { value: undefined }));
  await context.addInitScript(() => {
    const w = window as any; w.log = []; const t = () => performance.now().toFixed(0);
    for (const n of ["pushState", "replaceState"] as const) { const real = History.prototype[n]; History.prototype[n] = function (s: any, u: string, url?: any) { const from = location.pathname + location.hash; real.call(this, s, u, url); const to = location.pathname + location.hash; w.log.push(`${t()} ${n}${s?.__NA ? " by Next" : ""} ${from.slice(0, 24)} -> ${to.slice(0, 24)}`); } as any; }
    addEventListener("hashchange", () => w.log.push(`${t()} hashchange, now at ${location.hash.slice(0, 24)}`));
    addEventListener("load", () => w.log.push(`${t()} load`));
  });
  await context.addCookies([{ name: "__client_uat", value: `${Math.floor(Date.now() / 1000)}`, url: app.origin }, { name: "__session", value: app.token(user), url: app.origin }]);
  const page = await context.newPage(); page.setDefaultTimeout(10000);
  return { context, page, user, owner: `clerk:${user}` };
};
const rows = (page: Page) => page.evaluate(() => [...new Set(document.body.innerText.match(/F\d{3} (Shop|Blog) (high|low)( cart)?/g) ?? [])].sort());
const counts: Record<string, number> = {}; const add = (k: string) => { counts[k] = (counts[k] ?? 0) + 1; };
const usual = "snooze=active&feedStatus=needs_review";
const early = async (nav: boolean, wait: number, many: number) => {
  const { context, page, owner } = await signIn(nav); await seed(owner, all.slice(0, 20));
  const label = `EARLY ${nav ? "current browser" : "older browser"}, address set ${wait} ms after load:`;
  for (let i = 0; i < many; i++) try {
    await page.goto("about:blank"); await page.goto(app.origin + "/"); if (wait) await page.waitForTimeout(wait);
    await page.evaluate((h) => { (window as any).log.push(performance.now().toFixed(0) + " address set"); location.hash = h; }, `findings?workspaceOwner=${encodeURIComponent(owner)}&severity=high&${usual}`);
    let r: string[] = []; for (const end = Date.now() + 5000; Date.now() < end; await page.waitForTimeout(150)) { r = await rows(page); if (r.length && r.every((t) => / high/.test(t))) break; }
    const ok = r.length > 0 && r.every((t) => / high/.test(t)); add(`${label} ${ok ? "taken" : "LOST"}`);
    if (!ok) say(`${label} LOST, rows ${r.length}, ends at ${new URL(page.url()).hash.slice(0, 30) || "(none)"}: ${(await page.evaluate(() => (window as any).log)).join(" | ")}`);
  } catch (e) { say("ERROR early", (e as Error).message.split("\n")[0]); }
  await context.close();
};
const state = async (page: Page) => { const r = await rows(page); const msg = (await page.evaluate(() => document.body.innerText.match(/(Can.t|Cannot|Could not|not found|No access|Nothing open|No findings)[^\n]*/g) ?? [])).join(" / "); return `${r.length === 1 && r[0]!.startsWith("F901") ? "the shared queue" : r.length === 1 && r[0]!.startsWith("F801") ? "the company's list" : r.length ? `${r.length} own rows` : "NO ROWS"} ${msg.slice(0, 100)}`; };
// A shared queue is opened by its address, as a shared link does; then the real workspace switcher is used.
const shared = async (nav: boolean) => {
  const { context, page, user, owner } = await signIn(nav), them = `clerk:user_token_email_${randomUUID()}`;
  const step = async (name: string) => { await page.waitForTimeout(3500); add(`SHARED ${nav ? "current" : "older"} ${name}: ${await state(page)}`); };
  try {
    await seed(owner, all.slice(0, 6)); await seed(them, [{ t: "F901 Blog low", shop: false, high: false }]);
    await app.pool.query("INSERT INTO lux_finding_team_members(owner,user_id,email,role) VALUES($1,$2,'owner@example.test','member')", [them, user]);
    await page.goto(app.origin + "/"); await page.waitForTimeout(2500);
    const company = await page.evaluate(async () => { const { csrf } = await (await fetch("/api/state")).json(); const r = await fetch("/api/workspaces", { method: "POST", headers: { "content-type": "application/json", "x-lux-csrf": csrf }, body: JSON.stringify({ name: "Northwind" }) }); return (await r.json()).owner; });
    await seed(company, [{ t: "F801 Shop high", shop: true, high: true }]);
    await page.reload(); await page.waitForTimeout(2000);
    await page.evaluate((h) => { location.hash = h; }, `findings?workspaceOwner=${encodeURIComponent(them)}&${usual}`); await step("1 shared queue opened in Personal");
    const to = async (name: RegExp) => { await page.locator(".workspace-switcher").first().click(); await page.getByRole("menuitem", { name: "Switch workspace" }).click(); await page.getByRole("menuitemradio", { name }).click(); };
    await to(/^Northwind/); await step("2 switched to the company");
    await page.reload(); await step("3 company reloaded");
    await page.evaluate(() => { location.hash = "runs"; }); await page.waitForTimeout(800); await page.evaluate(() => { location.hash = "findings"; }); await step("4 Runs, then Findings");
    const tab = await context.newPage(); await tab.goto(app.origin + "/"); await tab.waitForTimeout(3500); add(`SHARED ${nav ? "current" : "older"} 5 company in a new tab: ${await state(tab)}`); await tab.close();
    await to(/^Personal/); await step("6 back in Personal");
  } catch (e) { say("ERROR shared", nav, (e as Error).message.split("\n").slice(0, 3).join(" / "), await page.evaluate(() => document.body.innerText.slice(0, 200)).catch(() => "")); }
  await context.close();
};
// A person clicks a project in the sidebar as soon as it can be clicked.
const click = async (nav: boolean, many: number) => {
  const { context, page, owner } = await signIn(nav); await seed(owner, all.slice(0, 20));
  const label = `CLICK ${nav ? "current" : "older"} browser, project clicked at once:`;
  for (let i = 0; i < many; i++) try {
    await page.goto("about:blank"); await page.goto(app.origin + "/");
    await page.locator("a, button").filter({ hasText: /^Shopproject$/ }).first().click();
    await page.evaluate(() => (window as any).log.push(performance.now().toFixed(0) + " clicked before here"));
    let r: string[] = []; for (const end = Date.now() + 5000; Date.now() < end; await page.waitForTimeout(150)) { r = await rows(page); if (r.length && r.every((t) => / Shop /.test(t))) break; }
    await page.waitForTimeout(300); r = await rows(page);
    const ok = r.length > 0 && r.every((t) => / Shop /.test(t)); add(`${label} ${ok ? "taken" : "LOST"}`);
    if (!ok) say(`${label} LOST, rows ${r.length}, ends at ${new URL(page.url()).hash.slice(0, 40) || "(none)"}: ${(await page.evaluate(() => (window as any).log)).join(" | ")}`);
    else if (i === 0) say(`${label} example: ${(await page.evaluate(() => (window as any).log)).join(" | ")}`);
  } catch (e) { say("ERROR click", (e as Error).message.split("\n").slice(0, 3).join(" / ")); }
  await context.close();
};
if (process.env.PART === "0") await Promise.all([shared(true), shared(false)]);
await Promise.all([true, false, true, false, true, false, true, false].map((nav) => click(nav, 20)));
for (const k of Object.keys(counts).sort()) say("COUNT", counts[k], k);
say("DONE"); await browser.close(); await app.close();
