// A real browser. Pages keep hidden copies of a control: a phone menu beside
// the desktop one, or the same ids in each tab. Ways that can go wrong:
// 1. An action fails although a person sees only one such control.
// 2. The hidden copy is used, or the choice does not follow the window size.
// 3. With two visible matches, one is guessed instead of asking the agent.
// 4. A wait for list rows fails because the list has more than one row, or it
//    passes while every match is still hidden.
// 5. A wait for something to go away passes while one copy still shows.
// 6. A control that appears later is no longer waited for.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./sqlite-store.ts";
import { Runner } from "../src/runner.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";

const page = `<!doctype html><title>Lab</title>
  <style>.phone{display:none}@media(max-width:600px){.phone{display:block}.desk{display:none}}</style>
  <nav class="phone"><button onclick="said.textContent='Phone home'">Home</button></nav>
  <nav class="desk"><button onclick="said.textContent='Desk home'">Home</button></nav>
  <section hidden><textarea id="batch"></textarea><button id="run">Run</button></section>
  <section><textarea id="batch"></textarea>
    <button id="run" onclick="said.textContent='Ran '+this.previousElementSibling.value">Run</button></section>
  <button class="twin">One</button><button class="twin">Two</button>
  <p id="said"></p><ul id="rows"></ul>
  <i class="busy" hidden>Loading</i><i class="busy">Loading</i>
  <b class="soon" hidden>Ready</b><b class="soon" hidden>Ready</b>
  <script>
    const busy = document.querySelectorAll(".busy")[1];
    setTimeout(() => {
      rows.innerHTML = "<li>1</li><li>2</li><li>3</li>";
      const late = document.createElement("button");
      late.id = "late"; late.textContent = "Late";
      late.onclick = () => { said.textContent = "Late worked"; };
      document.body.append(late);
      document.querySelectorAll(".soon")[1].hidden = false;
      busy.hidden = true;
    }, 1500);
  </script>`;

test("one visible control is used although hidden copies match", async () => {
  const site = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" }).end(page);
  });
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(site.address() as { port: number }).port}`;
  const store = new Store(await mkdtemp(join(tmpdir(), "lux-copies-")));
  const runner = new Runner(store);
  try {
    const project = store.insert(
      "project",
      projectSchema.parse({ origin, allowLocal: true }),
    );
    const agent = store.insert(
      "agent",
      agentSchema.parse({
        mode: "first",
        projectId: project.id,
        name: "Copies",
        task: "Use the lab.",
        rules: [{ path: "/*", methods: ["GET"] }],
      }),
    );
    const run = await runner.startRun(agent.id);
    store.update("run", run.id, { state: "running" });
    run.state = "running";
    const browser = async (action: string, args = {}) =>
      (
        await runner.executor.browserAction(run, {
          identity: "browser",
          action,
          ...args,
        })
      ).observation;
    const results: { case: string; ok: boolean; message?: string }[] = [];
    const attempt = async (name: string, work: () => Promise<unknown>) => {
      const message = await work().then(
        () => undefined,
        (error: Error) => error.message,
      );
      results.push({ case: name, ok: !message, message });
    };
    const says = async (text: string, action: string, args: object) =>
      assert.match(String((await browser(action, args)).body), RegExp(text));

    await browser("navigate", { url: origin + "/" });
    await attempt("wait for rows", () =>
      browser("wait", { selector: "#rows li" }),
    );
    await browser("reload");
    await attempt("wait until a hidden copy shows", async () => {
      const from = Date.now();
      await browser("wait", { selector: ".soon" });
      assert(Date.now() - from > 500, "It passed while every copy was hidden");
    });
    await browser("reload");
    await attempt("wait until no copy shows", async () => {
      const from = Date.now();
      await browser("wait", { selector: ".busy", state: "hidden" });
      assert(Date.now() - from > 500, "It passed while one copy still showed");
    });
    await browser("reload");
    await attempt("click a late control", () =>
      says("Late worked", "click", { selector: "#late" }),
    );
    await attempt("click the desktop menu", () =>
      says("Desk home", "click", { selector: "button:has-text('Home')" }),
    );
    await attempt("fill and run in the open tab", async () => {
      await browser("fill", { selector: "#batch", value: "0011" });
      await says("Ran 0011", "click", { selector: "#run" });
    });
    await browser("resize", { width: 390, height: 800 });
    await attempt("click the phone menu", () =>
      says("Phone home", "click", { selector: "button:has-text('Home')" }),
    );
    let unclear = "";
    await assert.rejects(
      browser("click", { selector: ".twin" }),
      (e: Error) => {
        unclear = e.message;
        return true;
      },
    );
    await mkdir("test-results", { recursive: true });
    await writeFile(
      "test-results/browser-hidden-copies.json",
      JSON.stringify({ results, unclear }, null, 2) + "\n",
    );
    assert.match(unclear, /resolved to 2 elements/);
    assert.deepEqual(
      results.filter((result) => !result.ok),
      [],
    );
  } finally {
    await runner.executor.browser?.close();
    store.close();
    site.close();
  }
});
