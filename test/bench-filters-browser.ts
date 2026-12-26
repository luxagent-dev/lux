// Throwaway: each list keeps its own filters and page on Back, Forward and reload.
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
const person = async (width: number) => {
  const user = `user_token_email_${randomUUID()}`, owner = `clerk:${user}`;
  const recs: [string, string, object][] = [];
  const pid: Record<string, string> = {}, rid: Record<string, string> = {};
  for (const name of ["Shop", "Blog"]) {
    pid[name] = randomUUID(); rid[name] = randomUUID();
    const project = { name: name + "project", origin: "https://shop.example" };
    recs.push(["project", pid[name]!, project], ["run", rid[name]!, { agentId: randomUUID(), state: "completed", completedAt: new Date(now).toISOString(), snapshot: { agent: { name: "Checkout", projectId: pid[name] }, project: { ...project, id: pid[name] } } }]);
  }
  all.forEach((f, i) => { const id = randomUUID(), n = f.shop ? "Shop" : "Blog"; recs.push(["finding", id, { createdAt: new Date(now - i * 60000).toISOString(), projectId: pid[n], runId: rid[n], title: f.t, severity: f.high ? "high" : "low", status: "confirmed", surface: "https://shop.example/pay", expected: "ok", actual: "bad", steps: "Pay.", basis: "ok", verification: "Reproduced.", evidenceIds: [], fingerprint: id }]); });
  await app.pool.query("INSERT INTO lux_records(owner,kind,id,data) SELECT $1,k,i::uuid,d::jsonb FROM unnest($2::text[],$3::text[],$4::text[]) u(k,i,d)", [owner, recs.map((r) => r[0]), recs.map((r) => r[1]), recs.map((r) => JSON.stringify({ createdAt: new Date(now).toISOString(), ...r[2], id: r[1] }))]);
  const context = await browser.newContext({ viewport: { width, height: 844 }, reducedMotion: "reduce" });
  await context.route(`${clerkBuildFixture().issuer}/**`, (r) => r.abort());
  await context.addCookies([{ name: "__client_uat", value: `${Math.floor(Date.now() / 1000)}`, url: app.origin }, { name: "__session", value: app.token(user), url: app.origin }]);
  const page = await context.newPage(); page.setDefaultTimeout(10000);
  return { context, page, pid, owner };
};
const usual = "snooze=active&feedStatus=needs_review";
const lists: Record<string, (f: F) => boolean> = { high: (f) => f.high, project: (f) => f.shop, search: (f) => f.cart, low: (f) => !f.high, every: () => true };
const rows = (page: Page) => page.evaluate(() => [...new Set(document.body.innerText.match(/F\d{3} (Shop|Blog) (high|low)( cart)?/g) ?? [])].sort());
const go = (page: Page, hash: string) => page.evaluate((h) => { location.hash = h; }, hash);
/** Which list and page is on screen, once it has stayed the same. */
const seen = async (page: Page, sigs: Record<string, string>, want: string) => {
  let last = "", same = 0, name = "";
  for (const end = Date.now() + 9000; Date.now() < end;) {
    const r = await rows(page).catch(() => [] as string[]); const sig = r.join();
    same = sig === last ? same + 1 : 0; last = sig;
    name = Object.keys(sigs).find((k) => sigs[k] === sig) ?? "";
    if (!name) { const fit = Object.entries(lists).filter(([, f]) => { const s = all.filter(f).length; return r.length && r.every((t) => f(all.find((x) => x.t === t)!)) && [50, s % 50].includes(r.length); }).map(([k]) => k); name = `unknown(${r.length} rows, fits ${fit.join("/")})`; }
    if (same >= 4 && (name === want || (want.endsWith("*") && name.startsWith(want.slice(0, -1))))) return name;
    await page.waitForTimeout(120);
  }
  return name;
};
const counts: Record<string, number> = {};
const walk = async (width: number, round: number) => {
  const { context, page, pid, owner } = await person(width);
  const sigs: Record<string, string> = {};
  const learn = async (name: string, f: string, size: number) => {
    let r: string[] = [];
    for (const end = Date.now() + 10000; Date.now() < end; await page.waitForTimeout(120)) { r = await rows(page); if (r.length === size && r.every((t) => lists[f]!(all.find((x) => x.t === t)!)) && !Object.values(sigs).includes(r.join())) { sigs[name] = r.join(); return check(`shows ${name}`, name); } }
    throw new Error(`never saw ${name}: ${r.length} rows, wanted ${size}; ${page.url()}`);
  };
  const check = async (step: string, want: string) => {
    const got = await seen(page, sigs, want);
    const filters = got.split(" ")[0] === want.replace("*", "").split(" ")[0];
    const k = `${filters ? (got === want || want.endsWith("*") ? "ok" : "PAGE") : "FILTERS"} ${width} ${step}: want ${want}, got ${got}`;
    counts[k] = (counts[k] ?? 0) + 1;
    if (!filters) say(`FAIL ${width} round ${round} ${step}: want ${want}, got ${got} at ${new URL(page.url()).hash.slice(0, 160)}`);
  };
  const size = (f: string, p: number) => Math.min(50, all.filter(lists[f]!).length - (p - 1) * 50);
  const next = () => page.getByRole("button", { name: "Next page" }).click();
  try {
    await page.goto(`${app.origin}/#findings?workspaceOwner=${encodeURIComponent(owner)}&severity=high&${usual}`);
    await learn("high 1", "high", size("high", 1));
    await next(); await learn("high 2", "high", size("high", 2));
    const again = page.waitForResponse((r) => /\/api\/findings/.test(r.url()), { timeout: 5000 }).then(() => "read", () => "not read");
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    const read = await again; await page.waitForTimeout(600);
    await check(`list read again (${read})`, "high 2");
    await page.reload(); await check("reload page 2", "high 2");
    await page.getByRole("link", { name: /^F\d{3} / }).nth(3).click(); await page.waitForURL(/#finding\//); await page.waitForTimeout(500);
    await page.goBack(); await check("Back from a finding on page 2", "high 2");
    await go(page, "runs"); await page.waitForTimeout(700);
    await page.goBack(); await check("Back from Runs", "high 2");
    const side = page.locator(".lux-sidebar").locator("a, button").filter({ hasText: /^Shopproject$/ }).first();
    if (!old && width === 1440) await side.click(); else await go(page, `findings?workspaceOwner=${encodeURIComponent(owner)}&projectId=${pid.Shop}&${usual}`);
    await learn("project 1", "project", size("project", 1));
    await next(); await learn("project 2", "project", size("project", 2));
    if (!old && width === 1440) { await page.keyboard.press("ControlOrMeta+k"); await page.getByPlaceholder("Search", { exact: true }).fill("cart"); await page.getByText(/^Show all \d+ matches/).click(); }
    else await go(page, `findings?workspaceOwner=${encodeURIComponent(owner)}&search=cart&snooze=all`);
    await learn("search 1", "search", size("search", 1));
    await next(); await learn("search 2", "search", size("search", 2));
    await page.reload(); await check("reload the search", "search 2");
    await page.goBack(); await check("Back to the project", "project *");
    await page.reload(); await check("reload the project", "project *");
    await page.goBack(); await check("Back to the severity list", "high *");
    await page.reload(); await check("reload the severity list", "high *");
    await page.goForward(); await check("Forward to the project", "project *");
    await page.reload(); await check("reload after Forward", "project *");
    await page.goForward(); await check("Forward to the search", "search *");
    await page.goBack(); await page.goBack(); await check("Back twice at once", "high *");
    await page.goForward(); await page.goForward(); await check("Forward twice at once", "search *");
    counts[`walks finished ${width}`] = (counts[`walks finished ${width}`] ?? 0) + 1;
  } catch (e) { say(`ERROR ${width} round ${round} ${(e as Error).message.split("\n").slice(0, 3).join(" / ")}`); }
  await context.close();
};
/** A page opened d ms after a filter, a search or a sort is chosen in the list's menu. */
const race = async (width: number, d: number) => {
  const { context, page, owner } = await person(width);
  try {
    await page.goto(`${app.origin}/#findings?workspaceOwner=${encodeURIComponent(owner)}&severity=high&${usual}`);
    await page.locator('[data-inbox-ready="true"]').waitFor(); await page.waitForTimeout(700);
    await page.getByRole("button", { name: /^Filter and view/ }).click();
    const item = page.locator('[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]').filter({ hasText: /^Unread only/ }).first();
    await item.waitFor(); await page.waitForTimeout(250);
    await page.evaluate((d) => addEventListener("click", () => { const run = () => { location.hash = "runs"; }; d < 0 ? queueMicrotask(run) : setTimeout(run, d); }, { once: true }), d);
    await item.click();
    await page.waitForURL(/#runs$/, { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(1500);
    const at = new URL(page.url()).hash;
    const k = `RACE ${width} ${at === "#runs" ? "kept" : "LOST"}`; counts[k] = (counts[k] ?? 0) + 1;
    if (at !== "#runs") say(`FAIL race ${width} ${d} ms: ended at ${at}`);
    await page.goBack(); await page.waitForTimeout(1200);
    const r = await rows(page), ok = r.length === 50 && r.every((t) => / high/.test(t));
    const b = `RACE ${width} Back shows the list with its filter: ${ok ? "ok" : `NO (${r.length} rows)`}`; counts[b] = (counts[b] ?? 0) + 1;
  } catch (e) { say(`ERROR race ${width} ${d} ${(e as Error).message.split("\n").slice(0, 3).join(" / ")}`); }
  await context.close();
};
const jobs: (() => Promise<void>)[] = process.env.PART === "0"
  ? [1, 2, 3, 4, 5, 6].flatMap((n) => [1440, 390].map((w) => () => walk(w, n)))
  : [1440, 390].flatMap((w) => [-1, 0, 0, ...Array.from({ length: 27 }, (_, i) => i * 15)].map((d) => () => race(w, d)));
await Promise.all([0, 1, 2, 3].map(async () => { for (let j; (j = jobs.shift());) await j(); }));
for (const k of Object.keys(counts).sort()) say("COUNT", counts[k], k);
say("DONE");
await browser.close(); await app.close();
