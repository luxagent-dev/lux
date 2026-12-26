// Throwaway: an address set just as the page loads; a moments when the page area is empty.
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
const pids: Record<string, string> = {}, ids: Record<string, string> = {}, runs: Record<string, string> = {};
const seed = async (owner: string, items: { t: string; shop: boolean; high: boolean }[]) => {
  const recs: [string, string, object][] = []; const pid: Record<string, string> = {}, rid: Record<string, string> = {};
  for (const name of ["Shop", "Blog"]) { pid[name] = randomUUID(); pids[owner] = pid[name]!; rid[name] = randomUUID(); runs[owner] = rid[name]!; const project = { name: name + "project", origin: "https://shop.example" };
    recs.push(["project", pid[name]!, project], ["run", rid[name]!, { agentId: randomUUID(), state: "completed", completedAt: new Date(now).toISOString(), snapshot: { agent: { name: "Checkout", projectId: pid[name] }, project: { ...project, id: pid[name] } } }]); }
  items.forEach((f, i) => { const id = randomUUID(), n = f.shop ? "Shop" : "Blog"; ids[owner] ??= id; recs.push(["finding", id, { createdAt: new Date(now - i * 60000).toISOString(), projectId: pid[n], runId: rid[n], title: f.t, severity: f.high ? "high" : "low", status: "confirmed", surface: "https://shop.example/pay", expected: "ok", actual: "bad", steps: "Pay.", basis: "ok", verification: "Reproduced.", evidenceIds: [], fingerprint: id }]); });
  await app.pool.query("INSERT INTO lux_records(owner,kind,id,data) SELECT $1,k,i::uuid,d::jsonb FROM unnest($2::text[],$3::text[],$4::text[]) u(k,i,d)", [owner, recs.map((r) => r[0]), recs.map((r) => r[1]), recs.map((r) => JSON.stringify({ createdAt: new Date(now).toISOString(), ...r[2], id: r[1] }))]);
};

const people = await Promise.all([1, 2, 3, 4].map(async () => { const user = `user_token_email_${randomUUID()}`; await seed(`clerk:${user}`, all.slice(0, 20)); return user; }));
const count: Record<string, number> = {}; const add = (k: string) => { count[k] = (count[k] ?? 0) + 1; };
const starts = old ? ["/#findings"] : ["/", "/#findings"];
const trial = async (user: string, start: string, n: number) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 844 } });
  await context.route(`${clerkBuildFixture().issuer}/**`, (r) => r.abort());
  await context.addCookies([{ name: "__client_uat", value: `${Math.floor(Date.now() / 1000)}`, url: app.origin }, { name: "__session", value: app.token(user), url: app.origin }]);
  const page = await context.newPage(); page.setDefaultTimeout(25000);
  let step = "open";
  try {
    const row = page.getByText("F000 Blog low cart").first();
    await page.goto(app.origin + start); await row.waitFor();
    step = "finding"; await row.click(); await page.waitForURL(/#finding\//); await page.waitForTimeout(400); await page.goBack(); await page.waitForURL((u) => !u.hash.startsWith("#finding/")); await row.waitFor();
    step = "reviews"; await page.locator("#reviews-nav").click(); await page.waitForURL("**/reviews"); await row.waitFor({ state: "detached" });
    const again = await page.evaluate(() => !!history.state && !history.state.__NA);
    step = "back"; await page.goBack(); await row.waitFor();
    step = "forward"; let loads = 0; page.on("load", () => loads++);
    const first = await page.evaluate(() => performance.timeOrigin);
    const went = await page.goForward({ timeout: 8000 }).then(() => "ok", (e) => (e as Error).message.split("\n")[0]);
    await page.waitForTimeout(4000);
    const now = await page.evaluate(() => ({ at: performance.timeOrigin, path: location.pathname + location.hash, h: [...document.querySelectorAll("h1")].map((e) => (e as HTMLElement).innerText).join("/") }));
    add(`${start} loadsAgain ${again}, load events ${loads}, new page ${now.at !== first}, ends at ${now.path} "${now.h}", forward ${went}`);
  } catch (e) { add(`${start} stopped at ${step}: ${(e as Error).message.split("\n")[0]} at ${page.url().replace(/[0-9a-f-]{36}/, "ID").slice(-60)}`); }
  await context.close();
};
const until = Date.now() + 330000; let n = 0;
while (Date.now() < until) { await Promise.all(people.flatMap((u) => starts.map((s) => trial(u, s, n++)))); }
for (const k of Object.keys(count).sort()) say("COUNT", count[k], k);
say("DONE"); await browser.close(); await app.close();
