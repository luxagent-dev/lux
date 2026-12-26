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

const people = await Promise.all([1, 2].map(async () => { const user = `user_token_email_${randomUUID()}`; await seed(`clerk:${user}`, all.slice(0, 20)); return user; }));
const count: Record<string, number> = {}; const add = (k: string) => { count[k] = (count[k] ?? 0) + 1; };
const places = ["default", "Findings", "unknown name", "Agents", "Runs", "Reviews", "finding", "Usage", "Project findings", "Settings", "Connections"];
let visits = 0, shown = 0;
const round = async (held: boolean, slow: boolean, control = false) => {
  const lock = held ? await app.pool.connect() : null;
  const opened = await Promise.all((control ? ["Agents"] : places).flatMap((place) => [1440, 390].map(async (width) => {
    const user = people[width === 390 ? 1 : 0]!; const context = await browser.newContext({ viewport: { width, height: 844 } });
    await context.route(`${clerkBuildFixture().issuer}/**`, (r) => r.abort());
    await context.addCookies([{ name: "__client_uat", value: `${Math.floor(Date.now() / 1000)}`, url: app.origin }, { name: "__session", value: app.token(user), url: app.origin }]);
    const page = await context.newPage(); page.setDefaultTimeout(30000);
    if (slow) await (await context.newCDPSession(page)).send("Emulation.setCPUThrottlingRate", { rate: 4 });
    if (control) await page.route((u) => u.pathname === "/", async (r) => { const res = await r.fetch(); const b = await res.text(); await r.fulfill({ response: res, body: b.replaceAll(">Agents<", ">Changed<").replaceAll(">Findings<", ">Changed<") }); });
    let how = "opened"; const note = (kind: string, text: string) => { const m = /#(4\d\d)|hydrat/i.exec(text); add(`${control ? "CONTROL " : ""}${m ? "HYDRATION" : "other"} ${kind} ${place} ${width} ${how}${held ? " held" : ""}${slow ? " slow" : ""}: ${text.replace(/\s+/g, " ").replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "ID").slice(0, 260)}`); };
    page.on("pageerror", (e) => note("pageerror", e.message)); page.on("console", (m) => { if (m.type() === "error" && !/ERR_FAILED|Failed to load resource|clerk/i.test(m.text())) note("console", m.text()); });
    const address = app.origin + ({ default: "/", Findings: "/#findings", "unknown name": "/#console", Agents: "/#agents", Runs: "/#runs", Reviews: "/reviews", Usage: "/#usage", "Project findings": `/#findings?projectId=${pids[`clerk:${user}`]}&snooze=active&feedStatus=needs_review`, Settings: "/#workspace/general", Connections: "/#connections", finding: `/#finding/${ids[`clerk:${user}`]}` } as Record<string, string>)[place]!;
    return { place, width, context, page, address, set: (h: string) => { how = h; } };
  })));
  for (const how of ["opened", "reloaded"]) {
    if (lock) { await lock.query("BEGIN"); await lock.query("LOCK TABLE lux_records IN ACCESS EXCLUSIVE MODE"); }
    const going = opened.map(({ page, address, set }) => { set(how); return (how === "reloaded" ? page.reload() : page.goto(address)).catch((e) => add(`ERROR ${(e as Error).message.split("\n")[0]}`)); });
    if (lock) { await new Promise((r) => setTimeout(r, 1500)); await lock.query("COMMIT"); }
    await Promise.all(going);
    await Promise.all(opened.map(async ({ page, place }) => { visits++; await page.waitForFunction(() => { const a = document.querySelector("#agents-nav"); return !document.querySelector(".starting") && !!a && Object.keys(a).some((k) => k.startsWith("__react")); }).then(() => shown++, () => add(`NOT STARTED ${place}`)); await page.waitForTimeout(700); }));
  }
  await Promise.all(opened.map(({ context }) => context.close())); lock?.release();
};
await round(false, false, true);
visits = shown = 0; const until = Date.now() + 300000;
while (Date.now() < until) for (const held of [false, true]) for (const slow of [false, true]) await round(held, slow);
say(`VISITS ${visits} started ${shown}`);
for (const k of Object.keys(count).sort()) say("COUNT", count[k], k);
say("DONE"); await browser.close(); await app.close();
