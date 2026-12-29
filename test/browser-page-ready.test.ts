import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./sqlite-store.ts";
import { Runner } from "../src/runner.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";

// Ways reading a page after an action can mislead an agent or slow it down:
// 1. The page is read while it still says "Loading", or shows the old value.
// 2. Data that needs a second request, made after the first one, is missed.
// 3. A click that opens another page is answered with the page it left.
// 4. A request that never ends, such as a long poll, holds up every action.
// 5. A picture that loads slowly holds up the text.
// 6. A page that never stops changing holds up the action.
// 7. A message box that opens once the data arrives blocks the wait.
// 8. A new page is read while its scripts still run, before they ask for data.
// 9. A new page that is still blank is taken as the finished page.
// 10. A page that asks for the same thing again and again holds up every action.
// 11. Treating that repeated request as unimportant also skips the data that
//     an action asked for.
// 12. Looking at a page again, without acting on it, waits too.
// 13. A page that is busy drawing is said to have no text, or its
//     accessibility tree fails, because reading it gets as little time as a
//     missing button.
const show = `const show = async (id, path) => {
  const out = document.getElementById(id); out.textContent = "Loading " + id;
  out.textContent = await (await fetch(path)).text(); };`;
const pages: Record<string, string> = {
  "/": `<p id="first"></p><p id="second"></p>
    <button id="rename" onclick="show('first', '/slow?renamed')">Rename</button>
    <button id="ask" onclick="fetch('/slow?ask').then(() => alert('Saved'))">Ask</button>
    <a id="next" href="/next">Next</a>
    <script>${show} show("first", "/slow?one").then(() => show("second", "/slow?two"));</script>`,
  "/next": `<p id="only"></p><script>${show} setTimeout(() => show("only", "/slow?next"), 120);</script>`,
  "/blank": `<p id="late"></p><script>setTimeout(() => { late.textContent = "Drawn late"; }, 700);</script>`,
  "/busy": `<p id="text"></p><p id="clock"></p><img src="/never.png">
    <button id="reload" onclick="show('text', '/slow?again')">Reload</button>
    <script>${show} fetch("/never"); show("text", "/slow?busy");
      let n = 0; setInterval(() => { clock.textContent = "tick " + n++; }, 5);</script>`,
  "/drawing": `<p>Drawing the chart</p><script>
    const draw = () => { const from = performance.now();
      while (performance.now() - from < 2300); setTimeout(draw); };
    setTimeout(draw, 50);</script>`,
  "/polling": `<p id="text"></p>
    <button id="save" onclick="show('text', '/slow?saved' + n++)">Save</button>
    <script>${show} let n = 0; setInterval(() => fetch("/slow?poll"), 200);</script>`,
};

test("agents see a page after its data has loaded", async () => {
  const site = createServer((req, res) => {
    const url = new URL(req.url || "/", "http://site");
    if (url.pathname.startsWith("/never")) return;
    if (url.pathname === "/slow")
      return void setTimeout(() => {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(`Loaded ${url.search.slice(1)}`);
      }, 300);
    const body = pages[url.pathname];
    res.writeHead(body ? 200 : 404, { "content-type": "text/html" });
    res.end(`<!doctype html><html><body>${body || ""}</body></html>`);
  });
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(site.address() as { port: number }).port}`;
  const store = new Store(await mkdtemp(join(tmpdir(), "lux-page-ready-")));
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
        name: "Reader",
        task: "Read the page.",
        rules: [{ path: "/*", methods: ["GET"] }],
      }),
    );
    const run = await runner.startRun(agent.id);
    store.update("run", run.id, { state: "running" });
    run.state = "running";
    const act = async (action: string, args = {}) => {
      const from = Date.now();
      const { observation } = await runner.executor.browserAction(run, {
        identity: "browser",
        action,
        ...args,
      });
      return {
        body: String(observation.body),
        dialog: observation.dialog as { message: string } | undefined,
        ms: Date.now() - from,
      };
    };
    // A page that holds up an action holds up every try. A busy machine holds up
    // one, so the fastest try shows which it was.
    const fastest = async (action: string, args: object, expected: RegExp) => {
      let ms = Infinity;
      for (let n = 0; n < 3; n++) {
        const result = await act(action, args);
        assert.match(result.body, expected);
        ms = Math.min(ms, result.ms);
      }
      return ms;
    };
    await act("inspect");

    const opened = await act("navigate", { url: origin + "/" });
    assert.match(opened.body, /Loaded one\s+Loaded two/);
    assert.match(
      (await act("click", { selector: "#rename" })).body,
      /Loaded renamed/,
    );
    assert.equal(
      (await act("click", { selector: "#ask" })).dialog?.message,
      "Saved",
    );
    await act("accept_dialog");
    assert.match(
      (await act("click", { selector: "#next" })).body,
      /Loaded next/,
    );

    assert.match(
      (await act("navigate", { url: origin + "/blank" })).body,
      /Drawn late/,
    );

    const busy = await fastest(
      "navigate",
      { url: origin + "/busy" },
      /Loaded busy/,
    );
    assert(busy < 6000, `opening a busy page took ${busy} ms`);
    const again = await fastest(
      "click",
      { selector: "#reload" },
      /Loaded again/,
    );
    assert(again < 2000, `an old request held up a click: ${again} ms`);

    await act("navigate", { url: origin + "/polling" });
    await act("click", { selector: "#save" });
    let saved = Infinity;
    for (let n = 1; n <= 3; n++) {
      const click = await act("click", { selector: "#save" });
      assert.match(click.body, new RegExp(`Loaded saved${n}`));
      saved = Math.min(saved, click.ms);
    }
    assert(saved < 1500, `polling held up a click: ${saved} ms`);
    const look = await fastest("inspect", {}, /Save/);
    assert(look < 1000, `looking at the page took ${look} ms`);

    // This page keeps a processor busy for as long as it is open, so it is last.
    const drawing = await act("navigate", {
      url: origin + "/drawing",
      identity: "drawing",
    });
    assert.match(drawing.body, /Drawing the chart/);
  } finally {
    await runner.executor.browser?.close();
    site.closeAllConnections();
    site.close();
  }
});
