// Throwaway: opens an agent from settings and presses Edit as soon as it can be pressed.
import { randomUUID } from "node:crypto";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { enterpriseBrowser } from "./enterprise-browser.ts";
const f = await enterpriseFixture("private-connectors-browser");
const user = `user_private_browser_${randomUUID().replaceAll("-", "")}`;
const owner = (await f.call(user, "/workspaces", "POST", { name: "Acme" })).data.owner;
const project = (await f.call(user, "/projects", "POST", { name: "Staging", origin: "https://staging.example.test" }, owner)).data;
const agent = (await f.call(user, "/agents", "POST", { projectId: project.id, model: "gpt-6.2-sol" }, owner)).data;
const app = await enterpriseBrowser(f, "edit-press");
const say = (...a: unknown[]) => console.log("WRITES", ...a);
const counts: Record<string, number> = {}; const add = (k: string) => { counts[k] = (counts[k] ?? 0) + 1; };
const end = Date.now() + 120000; let shown = 0;
const cases = ["list lands between press and release", "list already there", "list lands after the click", "ordinary click, list lands at a random moment"] as const;
await Promise.all([1440, 390, 1440, 390].map(async (width, lane) => {
  for (let i = lane; Date.now() < end; i++) {
    const what = cases[i % 4]!; const { page, context } = await app.page(user, owner, width, "dark"); page.setDefaultTimeout(15000); const k = `${width} ${what}:`;
    try {
      await page.waitForTimeout(1200); let hold = true, free = () => {}; const gate = new Promise<void>((r) => (free = r)); let held = 0;
      const asked: string[] = []; page.on("request", (r) => { if (/\/api\//.test(r.url())) asked.push(new URL(r.url()).pathname); });
      await page.route("**/api/history/search", async (route) => { if (hold) { held++; await gate; } await route.fallback(); });
      const release = () => { hold = false; free(); };
      if (what === "list already there") release();
      await page.goto(new URL(`#agent/${agent.id}`, page.url()).toString());
      const edit = page.getByRole("button", { name: "Edit agent settings", exact: true }); await edit.waitFor(); await page.waitForTimeout(500);
      const box = (await edit.boundingBox())!; const y = async () => (await edit.boundingBox())!.y; let moved = 0;
      if (what.startsWith("ordinary")) { setTimeout(release, Math.random() * 120); await edit.click(); }
      else {
        if (what === "list already there") await page.waitForTimeout(600);
        const at = (await edit.boundingBox())!; await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2); asked.length = 0; await page.mouse.down();
        if (what === cases[0]) { release(); for (let n = 0; n < 60 && !moved; n++) { await page.waitForTimeout(25); moved = Math.round((await y()) - at.y); } }
        await page.mouse.up(); if (what === cases[2]) { await page.waitForTimeout(300); release(); }
      }
      const ok = await page.getByRole("button", { name: "More options", exact: true }).waitFor({ timeout: 6000 }).then(() => true, () => false);
      add(`${k} ${ok ? "form opened" : "NO FORM"}${moved ? `, button moved ${moved} px` : ""}`);
      if (!ok && !what.startsWith("ordinary") && shown++ < 3) say(`after the click in "${k}" the page asked for: ${asked.join(" ") || "nothing"}; list requests held ${held}`);
      if (!ok && what.startsWith("ordinary")) add(`${k} NO FORM, button ${Math.round((await y()) - box.y)} px lower than before`);
    } catch (e) { add(`${k} ERROR ${(e as Error).message.split("\n")[0]}`); }
    await context.close();
  }
}));
for (const k of Object.keys(counts).filter((k) => !k.startsWith("ex ")).sort()) say("COUNT", counts[k], k);
say("DONE"); await app.close(); process.exit(0);
