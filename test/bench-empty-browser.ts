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

const watch = () => {
  const w = window as any; w.seen = [];
  const visible = (e: Element) => { const r = e.getBoundingClientRect(); if (r.width < 2 || r.height < 2 || r.bottom <= 0 || r.top >= innerHeight || r.right <= 0 || r.left >= innerWidth) return false; if (getComputedStyle(e).visibility !== "visible") return false; let o = 1; for (let p: Element | null = e; p; p = p.parentElement) o *= +getComputedStyle(p).opacity; return o > 0.05; };
  const look = () => {
    const frame = [...document.querySelectorAll(".lux-sidebar, .mobile-menu-bar")].some(visible);
    if (frame || document.querySelector(".lux-workspace")) {
      const areas = [...document.querySelectorAll(".lux-workspace")]; const outside = (e: Element | null) => !!e?.closest(".lux-sidebar, .mobile-menu-bar, .mobile-topbar, script, style"); const mains = document.querySelectorAll("main, .app-main").length; let text = "", hold = 0, fading = 0;
      for (const area of areas) {
        const walk = document.createTreeWalker(area, NodeFilter.SHOW_TEXT); for (let n; text.length < 60 && (n = walk.nextNode());) { const t = n.nodeValue!.trim(); if (t && n.parentElement && !outside(n.parentElement) && visible(n.parentElement)) text += t + " / "; }
        const holds = [...area.querySelectorAll('[class*="placeholder"], [class*=skeleton], img, input')].filter((e) => { if (outside(e)) return false; const r = e.getBoundingClientRect(); return r.width > 1 && r.height > 1 && getComputedStyle(e).visibility === "visible"; });
        hold += holds.filter(visible).length; fading += holds.length;
      }
      const kind = text ? "text" : hold ? "placeholders" : fading ? "EMPTY, placeholders fading in" : "EMPTY"; const last = w.seen.at(-1), t = performance.now(); if (last) { last.until = t; last.frames++; }
      const why = kind.startsWith("EMPTY") ? `${document.readyState === "loading" ? "page still arriving" : "page arrived"}, ${mains} page areas, ${document.querySelector(".lux-workspace.starting") ? "starting" : "not starting"}, ${document.querySelector(".lux-sidebar") ? "sidebar there" : "no sidebar yet"}, ${Math.round(document.documentElement.innerHTML.length / 1024 / 20) * 20} KB of page` : "";
      const inside = why && !document.querySelector(".starting") ? areas.map((a) => [...a.children].map((c) => `${c.tagName.toLowerCase()}.${String((c as HTMLElement).className).slice(0, 40)}`).join(" ")).join(" || ").slice(0, 300) : "";
      if (!last || last.kind !== kind || last.why !== why) w.seen.push({ kind, why, inside, frames: 1, text: text.slice(0, 50), from: t, until: t });
    }
    requestAnimationFrame(look);
  };
  requestAnimationFrame(look);
};
const counts: Record<string, number> = {}; const add = (k: string) => { counts[k] = (counts[k] ?? 0) + 1; }; const gaps: Record<string, number[]> = {}; const group: Record<string, number[]> = {};
const people = await Promise.all([1, 2].map(async () => { const user = `user_token_email_${randomUUID()}`; await seed(`clerk:${user}`, all.slice(0, 20)); return user; }));
const round = async (held: boolean, reload: boolean, control: boolean) => {
  const opened = await Promise.all(["Agents", "Runs", "Reviews", "finding", "Usage", "Project findings", "Settings", "Connections"].flatMap((place) => [1440, 390].map(async (width) => {
    const user = people[width === 390 ? 1 : 0]!; const context = await browser.newContext({ viewport: { width, height: 844 } });
    await context.route(`${clerkBuildFixture().issuer}/**`, (r) => r.abort()); await context.addInitScript(watch);
    if (control) await context.addInitScript(() => addEventListener("DOMContentLoaded", () => { const s = document.createElement("style"); s.textContent = ".lux-workspace *:not(.lux-sidebar, .lux-sidebar *, .mobile-topbar, .mobile-topbar *, .mobile-menu, .mobile-menu *) { visibility: hidden !important }"; document.head.append(s); }));
    await context.addCookies([{ name: "__client_uat", value: `${Math.floor(Date.now() / 1000)}`, url: app.origin }, { name: "__session", value: app.token(user), url: app.origin }]);
    const page = await context.newPage(); page.setDefaultTimeout(25000);
    const address = app.origin + ({ Agents: "/#agents", Runs: "/#runs", Reviews: "/reviews", Usage: "/#usage", "Project findings": `/#findings?projectId=${pids[`clerk:${user}`]}&snooze=active&feedStatus=needs_review`, Settings: "/#workspace/general", Connections: "/#connections", finding: `/#finding/${ids[`clerk:${user}`]}` } as Record<string, string>)[place]!;
    if (reload) { await page.goto(address); await page.waitForTimeout(1500); }
    return { place, width, context, page, address };
  })));
  const lock = held ? await app.pool.connect() : null; if (lock) { await lock.query("BEGIN"); await lock.query("LOCK TABLE lux_records IN ACCESS EXCLUSIVE MODE"); }
  const going = opened.map(({ page, address }) => (reload ? page.reload({ waitUntil: "commit" }) : page.goto(address, { waitUntil: "commit" })).catch(() => null));
  if (lock) { await new Promise((r) => setTimeout(r, 3000)); await lock.query("COMMIT"); lock.release(); }
  await Promise.all(going);
  await Promise.all(opened.map(async ({ place, width, context, page }) => {
    const label = `${control ? "CONTROL " : ""}${held ? "server held 3 s" : "ordinary"}, ${reload ? "reload" : "direct"}, ${width}`;
    try {
      await page.waitForFunction(() => { const l = (window as any).seen?.at(-1); return l && l.kind === "text" && !document.querySelector(".starting") && l.until - l.from > 900; }, null, { timeout: control ? 3000 : 20000 }).catch((e) => { if (!control) throw e; });
      const seen = (await page.evaluate(() => (window as any).seen)) as { kind: string; why: string; inside: string; frames: number; text: string; from: number; until: number }[];
      for (const [i, e] of seen.entries()) if (e.kind.startsWith("EMPTY") && !control) { const ms = (seen[i + 1]?.from ?? e.until) - e.from; const before = !seen.slice(0, i).some((x) => !x.kind.startsWith("EMPTY")); (group[`${before ? "BEFORE" : "AFTER"} ${width}`] ??= []).push(ms); if (!before) { (group[`AFTER ${width} ${place}`] ??= []).push(ms); if ((counts["z" + place + width] ?? 0) < 1) { add("z" + place + width); say(`INSIDE ${place} ${width}: ${e.inside}`); } } add(`WHY ${before ? "BEFORE" : "AFTER"} ${before ? "" : place + " "}${held ? "held" : "ordinary"}: ${e.kind}: ${e.why}, ${i === 0 ? "first thing seen" : "after " + seen[i - 1]!.kind}, before ${seen[i + 1]?.kind ?? "nothing"}, ${ms <= 50 ? "up to 50 ms" : ms <= 200 ? "51-200 ms" : "MORE than 200 ms"}`); }
      const empty = seen.map((s, i) => ({ ms: Math.round((seen[i + 1]?.from ?? s.until) - s.from), kind: s.kind })).filter((s) => s.kind.startsWith("EMPTY"));
      const longest = Math.max(0, ...empty.map((e) => e.ms)); (gaps[label] ??= []).push(longest);
      add(`${label}: ${longest === 0 && !empty.length ? "never empty" : longest <= 200 ? "empty for up to 200 ms" : "EMPTY for more than 200 ms"}`);
      if (longest > 200 && (counts["x" + label] ?? 0) < 2) { add("x" + label); say(`${label} ${place}: ${seen.map((s, i) => `${s.kind} ${Math.round((seen[i + 1]?.from ?? s.until) - s.from)} ms${s.text ? ` "${s.text}"` : ""}`).join(" | ").slice(0, 500)}`); }
      if (held && !reload && (counts["y" + place + width] ?? 0) < 1) { add("y" + place + width); say(`example ${label} ${place}: ${seen.map((s, i) => `${s.kind} ${Math.round((seen[i + 1]?.from ?? s.until) - s.from)} ms${s.text ? ` "${s.text}"` : ""}`).join(" | ").slice(0, 400)}`); }
    } catch (e) { add(`${label} ERROR ${place} ${(e as Error).message.split("\n")[0]}`); }
    await context.close();
  }));
};
await round(false, false, false); for (const k of Object.keys(counts)) delete counts[k]; for (const k of Object.keys(gaps)) delete gaps[k];
await round(true, false, true);
for (let i = 0; i < 3; i++) for (const held of [true, false]) for (const reload of [false, true]) await round(held, reload, false);
for (const k of Object.keys(counts).filter((k) => !/^[xyz]/.test(k)).sort()) say("COUNT", counts[k], k);
for (const [k, v] of Object.entries(gaps)) say(`GAPMS ${k}: longest empty ${Math.max(...v)} ms, middle ${v.sort((a, b) => a - b)[v.length >> 1]} ms`);
for (const [k, v] of Object.entries(group)) say(`GROUP ${k}: ${v.length} empty stretches, longest ${Math.round(Math.max(...v))} ms`); say("DONE"); await browser.close(); await app.close();
