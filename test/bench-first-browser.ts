// Throwaway: an address set just as the page loads; a which page each drawn frame shows.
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
const ids: Record<string, string> = {}, runs: Record<string, string> = {};
const seed = async (owner: string, items: { t: string; shop: boolean; high: boolean }[]) => {
  const recs: [string, string, object][] = []; const pid: Record<string, string> = {}, rid: Record<string, string> = {};
  for (const name of ["Shop", "Blog"]) { pid[name] = randomUUID(); rid[name] = randomUUID(); runs[owner] = rid[name]!; const project = { name: name + "project", origin: "https://shop.example" };
    recs.push(["project", pid[name]!, project], ["run", rid[name]!, { agentId: randomUUID(), state: "completed", completedAt: new Date(now).toISOString(), snapshot: { agent: { name: "Checkout", projectId: pid[name] }, project: { ...project, id: pid[name] } } }]); }
  items.forEach((f, i) => { const id = randomUUID(), n = f.shop ? "Shop" : "Blog"; ids[owner] ??= id; recs.push(["finding", id, { createdAt: new Date(now - i * 60000).toISOString(), projectId: pid[n], runId: rid[n], title: f.t, severity: f.high ? "high" : "low", status: "confirmed", surface: "https://shop.example/pay", expected: "ok", actual: "bad", steps: "Pay.", basis: "ok", verification: "Reproduced.", evidenceIds: [], fingerprint: id }]); });
  await app.pool.query("INSERT INTO lux_records(owner,kind,id,data) SELECT $1,k,i::uuid,d::jsonb FROM unnest($2::text[],$3::text[],$4::text[]) u(k,i,d)", [owner, recs.map((r) => r[0]), recs.map((r) => r[1]), recs.map((r) => JSON.stringify({ createdAt: new Date(now).toISOString(), ...r[2], id: r[1] }))]);
};
const counts: Record<string, number> = {}; const add = (k: string, n = 1) => { counts[k] = (counts[k] ?? 0) + n; };
const watch = () => {
  const w = window as any; w.seen = [];
  const drawn = (e: Element) => { // on screen, visible, and nothing over it
    const r = e.getBoundingClientRect(); if (r.width < 2 || r.height < 2 || r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) return false;
    for (let p: Element | null = e; p; p = p.parentElement) if (+getComputedStyle(p).opacity < 0.05) return false;
    if (getComputedStyle(e).visibility !== "visible") return false;
    const top = document.elementFromPoint(Math.min(innerWidth - 1, r.left + Math.min(8, r.width / 2)), Math.min(innerHeight - 1, Math.max(0, r.top + r.height / 2))); return !top || e.contains(top) || top.contains(e);
  };
  const look = () => {
    if (document.body) {
      const heads = [...document.querySelectorAll("h1")].filter((e) => drawn(e)).map((e) => e.textContent!.trim());
      const rows = [...document.querySelectorAll("a, button, td, p, span")].filter((e) => /^F\d{3} /.test(e.textContent!.trim()) && !e.closest("h1")).slice(0, 40).filter((e) => drawn(e)); const where = rows[0] ? [...(function* () { for (let p: Element | null = rows[0]!; p && p !== document.body; p = p.parentElement) if (p.className && typeof p.className === "string") yield p.className.split(" ").slice(0, 2).join("."); })()].slice(0, 7).join(" < ") + " | h1s in page: " + [...document.querySelectorAll("h1")].map((h) => h.textContent + (drawn(h) ? "" : " (not drawn)")).join(",") : "";
      const marks = [...document.querySelectorAll('[aria-current="page"], [data-sidebar="menu-button"][data-active]')].filter((e) => drawn(e) && getComputedStyle(e).backgroundColor !== "rgba(0, 0, 0, 0)").map((e) => (e as HTMLElement).innerText.trim().split("\n")[0]);
      const now = JSON.stringify({ heads, rows: rows.length > 0, where: heads.length ? "" : where, marks: [...new Set(marks)] });
      const last = w.seen.at(-1), t = performance.now(); if (last) last.until = t;
      if (last?.now !== now) w.seen.push({ now, from: t, until: t });
    }
    requestAnimationFrame(look);
  };
  requestAnimationFrame(look);
};
const visit = async (place: string, width: number, slow: number, reload: boolean) => {
  const user = `user_token_email_${randomUUID()}`, owner = `clerk:${user}`; await seed(owner, all.slice(0, 20));
  const context = await browser.newContext({ viewport: { width, height: 844 }, reducedMotion: "reduce" });
  await context.route(`${clerkBuildFixture().issuer}/**`, (r) => r.abort()); await context.addInitScript(watch);
  await context.addCookies([{ name: "__client_uat", value: `${Math.floor(Date.now() / 1000)}`, url: app.origin }, { name: "__session", value: app.token(user), url: app.origin }]);
  const page = await context.newPage(); page.setDefaultTimeout(25000);
  const label = `${place} ${width}${slow > 1 ? " slow processor" : ""}${reload ? " reload" : ""}`;
  try {
    if (slow > 1) await (await context.newCDPSession(page)).send("Emulation.setCPUThrottlingRate", { rate: slow });
    const address = ({ Agents: "/#agents", Runs: "/#runs", Reviews: "/reviews", finding: `/#finding/${ids[owner]}` } as Record<string, string>)[place]!;
    await page.goto(app.origin + address);
    const right = (l: { heads: string[] }) => place === "finding" ? l.heads.some((h) => /^F000 /.test(h)) : l.heads.length === 1 && l.heads[0] === place;
    const arrive = async () => { for (const end = Date.now() + 20000; ; await page.waitForTimeout(100)) { const l = await page.evaluate(() => (window as any).seen.at(-1)?.now).catch(() => null); if (l && right(JSON.parse(l))) break; if (Date.now() > end) { add(`NEVER ARRIVED ${label}`); say("NEVER", label, await page.evaluate(() => JSON.stringify((window as any).seen).slice(0, 700))); break; } } await page.waitForTimeout(700); };
    await arrive(); if (reload) { await page.reload(); await arrive(); }
    const seen = (await page.evaluate(() => (window as any).seen)) as { now: string; from: number; until: number }[];
    let bad = 0, mark = 0; const what: string[] = [];
    for (const [i, s] of seen.entries()) {
      const l = JSON.parse(s.now) as { heads: string[]; rows: boolean; marks: string[] }; const ms = (seen[i + 1]?.from ?? s.until) - s.from;
      const heads = l.heads.filter((h) => place === "finding" ? !/^F000 /.test(h) && !(width === 1440 && h === "Findings") : h !== place);
      const rows = l.rows && !l.heads.includes(place) && !(place === "Runs" && /run-list/.test((l as any).where ?? "")) && (place === "Agents" || place === "Runs" || place === "Reviews" || (place === "finding" && width === 390 && !l.heads.some((h) => /^F000 /.test(h))));
      const marks = l.marks.filter((m) => m !== (place === "finding" ? "Findings" : place));
      if (heads.length || rows) { bad += ms; what.push(`${ms.toFixed(0)} ms ${heads.join("+") || "list rows"} in ${s.now}`); }
      if (marks.length) { mark += ms; what.push(`${ms.toFixed(0)} ms mark on ${marks.join("+")}`); }
    }
    add(`${bad ? "WRONG PAGE" : "right page only"} ${label}`); if (mark) add(`WRONG MARK ${label}`);
    if (what.length && (counts["shown " + label] ?? 0) < 3) { add("shown " + label); say("SAW", label, what.join(", ")); }
  } catch (e) { add(`ERROR ${label}`); say("ERROR", label, (e as Error).message.split("\n")[0]); }
  await context.close();
};
await visit("Agents", 1440, 1, false); for (const k of Object.keys(counts)) delete counts[k];
const jobs = [0, 1, 2, 3, 4, 5].flatMap((n) => ["Agents", "Runs", "Reviews", "finding"].flatMap((p) => [1440, 390].flatMap((w) => [() => visit(p, w, 1, n % 3 === 2), () => visit(p, w, 5, n % 3 === 2)])));
await Promise.all([0, 1, 2].map(async () => { for (let j; (j = jobs.shift());) await j(); }));
for (const k of Object.keys(counts).filter((k) => !k.startsWith("shown ")).sort()) say("COUNT", counts[k], k);
say("DONE"); await browser.close(); await app.close();
