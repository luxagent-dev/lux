// Throwaway: records every address write while the dashboard opens, then opens Runs in each gap.
import { randomUUID } from "node:crypto";
import { chromium, type Page } from "playwright";
import { clerkBuildFixture } from "./clerk-build-fixture.ts";
import { createHostedHTTPFixture } from "./hosted-http-fixture.ts";
const email = "owner@example.test", password = "a long enough password";
const app = await createHostedHTTPFixture();
const own = await createHostedHTTPFixture({ LUX_RUNTIME: "local", LUX_IDENTITY: "local", LUX_OWNER_EMAIL: email, LUX_OWNER_PASSWORD: password });
const say = (...a: unknown[]) => console.log("WRITES", ...a);
const now = new Date().toISOString();
const seed = async (owner: string) => {
  const rec = (kind: string, id: string, data: object) => app.pool.query("INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4)", [owner, kind, id, JSON.stringify({ id, createdAt: now, ...data })]);
  const [projectId, runId, id] = [randomUUID(), randomUUID(), randomUUID()];
  const project = { name: "Fieldwork", origin: "https://fieldwork.example" };
  await rec("project", projectId, project);
  await rec("run", runId, { agentId: randomUUID(), state: "completed", completedAt: now, snapshot: { agent: { name: "Checkout", projectId }, project: { ...project, id: projectId } } });
  await rec("finding", id, { projectId, runId, title: "Saved address disappears", severity: "high", status: "confirmed", surface: "https://fieldwork.example/checkout", expected: "ok", actual: "bad", steps: "Place an order.", basis: "ok", verification: "Reproduced.", evidenceIds: [], fingerprint: id });
  return id;
};
const init = () => {
  const w = window as any;
  w.log = []; w.answered = false; w.after = -1; w.count = 0;
  const plan = JSON.parse(sessionStorage.getItem("plan") || "null");
  const go = () => { w.log.push("OPEN runs"); location.hash = "runs"; };
  for (const n of ["pushState", "replaceState"] as const) {
    const real = History.prototype[n];
    History.prototype[n] = function (state: any, t: string, url?: any) {
      const from = location.pathname + location.hash;
      real.call(this, state, t, url as string);
      const to = url === undefined || url === null ? "(no address)" : new URL(url, location.href).pathname + new URL(url, location.href).hash;
      w.log.push(`${performance.now().toFixed(0)} ${n} ${from === to ? "same" : "CHANGED from " + from} -> ${to}${state?.__NA ? " next" : ""}`);
      if (plan?.write && w.count + 1 === plan.write && location.pathname === "/") queueMicrotask(go);
      if (location.pathname === "/") w.count++;
    } as any;
  }
  addEventListener("hashchange", () => w.log.push(`${performance.now().toFixed(0)} hashchange ${location.hash}`));
  const f = window.fetch;
  window.fetch = async (...a) => { const r = await f(...a); const u = String((a[0] as any)?.url ?? a[0]); if (/\/api\/(?!diagnostics|csp)/.test(u)) w.log.push(performance.now().toFixed(0) + " answer " + r.status + " " + u.split("?")[0]); if (/\/api\/(?!diagnostics|csp)/.test(u) && !w.answered) { w.answered = true; w.log.push(performance.now().toFixed(0) + " first answer"); if (plan?.delay !== undefined) setTimeout(go, plan.delay); } return r; };
};
const browser = await chromium.launch();
const hosted = async (width: number) => {
  const user = `user_token_email_${randomUUID()}`;
  const id = await seed(`clerk:${user}`);
  const context = await browser.newContext({ viewport: { width, height: 844 }, reducedMotion: "reduce" });
  await context.route(`${clerkBuildFixture().issuer}/**`, (r) => r.abort());
  await context.addCookies([{ name: "__client_uat", value: `${Math.floor(Date.now() / 1000)}`, url: app.origin }, { name: "__session", value: app.token(user), url: app.origin }]);
  await context.addInitScript(init);
  const page = await context.newPage(); page.setDefaultTimeout(10000);
  return { context, page, id, owner: `clerk:${user}` };
};
const settle = async (page: Page) => { await page.waitForFunction(() => (window as any).answered).catch(async (e) => { say("NOANSWER", page.url(), JSON.stringify(await page.evaluate(() => [(window as any).log, document.body.innerText.slice(0, 300)]))); throw e; }); await page.waitForTimeout(1800); };
type Plan = { write?: number; delay?: number } | null;
const plan = (page: Page, p: Plan) => page.evaluate((p) => sessionStorage.setItem("plan", JSON.stringify(p)), p);
// Each opens the dashboard with the plan in place and returns when it is open.
const ways: Record<string, (width: number, p: Plan) => Promise<{ page: Page; close: () => Promise<void> }>> = {};
const byAddress = (address: (o: { id: string; owner: string }) => string, first?: (o: { id: string; owner: string }) => string) => async (width: number, p: Plan) => {
  const o = await hosted(width);
  await o.page.goto(app.origin + "/robots.txt");
  if (first) { await o.page.goto(app.origin + "/" + first(o)); await settle(o.page); await o.page.goto(app.origin + "/robots.txt"); }
  await plan(o.page, p);
  await o.page.goto(app.origin + "/" + address(o));
  return { page: o.page, close: () => o.context.close() };
};
ways["no address"] = byAddress(() => "");
ways["default filters"] = byAddress(() => "#findings");
ways["short filter address"] = byAddress(() => "#findings?severity=high&snooze=all");
ways["full filter address"] = byAddress((o) => `#findings?severity=high&snooze=all&sort=default&workspaceOwner=${encodeURIComponent(o.owner)}`);
ways["finding, remembered filters"] = byAddress((o) => `#finding/${o.id}`, () => "#findings?severity=high&snooze=all");
ways["list, remembered filters"] = byAddress(() => "#findings", () => "#findings?severity=high&snooze=all");
ways["own sign-in"] = async (width, p) => {
  const context = await browser.newContext({ viewport: { width, height: 844 }, reducedMotion: "reduce" });
  await context.addInitScript(init);
  const page = await context.newPage(); page.setDefaultTimeout(10000);
  await page.goto(own.origin + "/sign-in");
  await page.evaluate((p) => { const w = window as any; (sessionStorage as any).setItem("plan", JSON.stringify(p)); w.log = []; w.count = 0; }, p);
  if (p) { await page.reload(); }
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  return { page, close: () => context.close() };
};
const part = +(process.env.PART || 0);
for (const [name, open] of Object.entries(ways).filter((_, i) => i % 3 === part)) for (const width of [1440, 390]) {
  let writes = 0;
  try {
    const { page, close } = await open(width, null);
    await settle(page);
    writes = await page.evaluate(() => (window as any).count);
    say(`== ${name} ${width}: ${writes} writes, ends at ${new URL(page.url()).hash}`);
    for (const l of await page.evaluate(() => (window as any).log)) say("  ", l);
    await close();
  } catch (e) { say(`== ${name} ${width} FAILED ${(e as Error).message.split("\n")[0]}`); }
  const plans: Plan[] = [...Array.from({ length: writes }, (_, i) => ({ write: i + 1 })), ...Array.from({ length: 12 }, () => ({ delay: Math.round(Math.random() * 600) }))];
  const result: string[] = [];
  await Promise.all([0, 1, 2, 3].map(async (lane) => {
    for (let i = lane; i < plans.length; i += 4) {
      const p = plans[i]!;
      try {
        const { page, close } = await open(width, p);
        await page.waitForFunction(() => (window as any).log.includes("OPEN runs"));
        await page.waitForTimeout(1500);
        const at = new URL(page.url()).hash;
        result.push(`${p.write ? "write" : "time"} ${at === "#runs" ? "kept" : "LOST"}`);
        if (at !== "#runs") say(`LOST ${name} ${width} ${JSON.stringify(p)} -> ${at}: ${(await page.evaluate(() => (window as any).log)).slice(-7).join(" | ")}`);
        await close();
      } catch (e) { result.push("error"); say(`ERROR ${name} ${width} ${JSON.stringify(p)} ${(e as Error).message.split("\n")[0]}`); }
    }
  }));
  const n = (s: string) => result.filter((r) => r === s).length;
  say(`GAP ${name} ${width}: right after a write lost ${n("write LOST")} of ${n("write LOST") + n("write kept")}; at a random time lost ${n("time LOST")} of ${n("time LOST") + n("time kept")}; errors ${n("error")}`);
}
if (part === 3) await Promise.all([["no address", 1440], ["no address", 390], ["default filters", 1440], ["default filters", 390], ["own sign-in", 1440], ["own sign-in", 390]].map(async ([name, width]) => {
  const got: string[] = [];
  for (let i = 0; i < 6; i++) {
    const { page, close } = await ways[name as string]!(width as number, null);
    try {
      await settle(page);
      const listState = await page.evaluate(() => JSON.stringify(Object.keys(history.state ?? {})));
      await page.evaluate(() => { (window as any).mark = 1; location.hash = "runs"; }); await page.waitForTimeout(600);
      await page.evaluate(() => { setTimeout(() => history.back(), 0); }); await page.waitForTimeout(2500);
      const kept = await page.evaluate(() => (window as any).mark === 1);
      got.push(`${kept ? "stayed" : "RELOADED"} at ${new URL(page.url()).hash.split("?")[0]} state ${listState}`);
    } catch (e) { got.push("error " + (e as Error).message.split("\n")[0]); }
    await close();
  }
  for (const g of new Set(got)) say(`RELOAD ${name} ${width}: ${got.filter((x) => x === g).length} of 6 ${g}`);
}));
say("DONE");
await browser.close(); await app.close(); await own.close();
