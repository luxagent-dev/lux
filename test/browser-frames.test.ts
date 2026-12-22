import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./sqlite-store.ts";
import { Runner } from "../src/runner.ts";
import { agentSchema, projectSchema, type Observation } from "../src/domain.ts";

// Ways embedded frames can fail or escape Lux:
// 1. Text and controls in a frame, or in a frame inside it, are missing.
// 2. A control's returned selector does not work for the next action.
// 3. Keys do not reach a frame after a click in it.
// 4. A password or card field in a frame is readable in a screenshot.
// 5. The agent reads, uses, or types a secret into another site's frame.
// 6. Hidden frames are listed as if a person could see them.
// 7. Paging skips or repeats controls when frames share the list.
// 8. A frame that never answers holds up the whole page.
const pages: Record<string, string> = {
  "/": `<h1>Shop</h1><button id="outside">Outer</button>
    <iframe id="game" src="/game" width="600" height="260"></iframe>
    <iframe id="ads" src="https://ads.example/" width="200" height="60"></iframe>
    <iframe id="hidden" src="/hidden" style="display:none"></iframe>`,
  "/game": `<h2>Game</h2><button id="start" onclick="result.textContent='Started'">Start</button>
    <p id="result">Waiting</p><p id="keys"></p>
    <select id="level"><option value="easy">Easy</option><option value="hard">Hard</option></select>
    <iframe title="Card form" src="/card" width="500" height="120"></iframe>
    <script>onkeydown = e => { keys.textContent += e.key; }</script>`,
  "/card": `<style>body{margin:0}</style><input id="pin" type="password" aria-label="PIN"
      style="display:block;width:400px;height:60px;border:0;background:#0f0">
    <button id="pay" onclick="done.textContent='Paid with ' + pin.value.length">Pay</button><p id="done"></p>`,
  "/hidden": `<button id="ghost">Ghost</button>`,
  "/many": `${"<button>Outer</button>".repeat(60)}<iframe id="list" src="/list" width="600" height="400"></iframe>`,
  "/list": Array.from(
    { length: 70 },
    (_, i) => `<button id="b${i}">B${i}</button>`,
  ).join(""),
  "/stuck": `<h1>Page with a stuck frame</h1><iframe id="slow" src="/never" width="300" height="100"></iframe>`,
};

test("agents can use embedded frames without leaving the test's scope", async () => {
  const site = createServer((req, res) => {
    if (req.url === "/never") return;
    const body = pages[req.url || ""];
    res.writeHead(body ? 200 : 404, { "content-type": "text/html" });
    res.end(`<!doctype html><html><body>${body || ""}</body></html>`);
  });
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(site.address() as { port: number }).port}`;
  const store = new Store(await mkdtemp(join(tmpdir(), "lux-browser-frames-")));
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
        name: "Frames",
        task: "Use the embedded game.",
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
    type Control = { selector: string; text: string; label: string | null };
    const controls = (seen: Observation) => (seen.controls || []) as Control[];
    const named = (seen: Observation, name: string) => {
      const found = controls(seen).find(
        (item) => item.text === name || item.label === name,
      );
      assert(found, `${name} is missing from the controls`);
      return found.selector;
    };

    // Another site answers its frame, as an advert or a widget would.
    await browser("inspect");
    await runner.executor
      .browser!.contexts()[0]!
      .route("https://ads.example/**", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: `<p>Buy now</p><input id="email" aria-label="Ad email">`,
        }),
      );
    await browser("navigate", { url: origin + "/" });
    await browser("wait", { selector: "#game >>> iframe >>> #pay" });
    const first = await browser("inspect");
    const text = String(first.body);
    assert.match(text, /Shop[\s\S]*Game[\s\S]*Waiting/);
    assert.doesNotMatch(text, /Ghost|Buy now/);
    assert.match(text, /ads\.example/);
    assert(!controls(first).some((item) => /Ghost|Ad email/.test(item.text)));

    const start = await browser("click", { selector: named(first, "Start") });
    assert.match(String(start.body), /Started/);
    const typed = await browser("press", { key: "q" });
    assert.match(String(typed.body), /Started\s+q/);
    // A whole word goes key by key, in order, and then the key is pressed.
    const word = await browser("press", { value: "crane", key: "Enter" });
    assert.match(String(word.body), /qcraneEnter/);
    await assert.rejects(
      browser("press", { value: "{{secret:password}}" }),
      /Use fill/,
    );
    await assert.rejects(browser("press"), /key or/);
    await browser("select", { selector: "#game >>> #level", value: "hard" });
    await browser("fill", { selector: named(first, "PIN"), value: "4321" });
    const paid = await browser("click", { selector: named(first, "Pay") });
    assert.match(String(paid.body), /Paid with 4/);
    const part = await browser("inspect", { selector: "#game" });
    assert.match(String(part.body), /Started/);
    assert.doesNotMatch(String(part.body), /Shop/);
    assert.match(String((await browser("accessibility")).body), /button "Pay"/);

    await assert.rejects(
      browser("fill", {
        selector: "#ads >>> #email",
        value: "{{secret:password}}",
      }),
      /outside this test's scope/,
    );
    await assert.rejects(
      browser("click", { selector: "#outside >>> button" }),
      /not a frame/,
    );

    // The PIN field is plain green, so any green left means it was not hidden.
    const shot = await browser("screenshot", {
      selector: named(first, "Pay"),
      caption: "Card form",
    });
    const screenshot = shot.screenshot as { data: string };
    assert(shot.mark, "a control in a frame could not be marked");
    const viewer = await runner.executor.browser!.newPage();
    const green = await viewer.evaluate(async (data) => {
      const image = new Image();
      image.src = `data:image/jpeg;base64,${data}`;
      await image.decode();
      const canvas = new OffscreenCanvas(image.width, image.height);
      const draw = canvas.getContext("2d")!;
      draw.drawImage(image, 0, 0);
      const { data: pixels } = draw.getImageData(
        0,
        0,
        image.width,
        image.height,
      );
      let count = 0;
      for (let i = 0; i < pixels.length; i += 4)
        if (pixels[i]! < 60 && pixels[i + 1]! > 200 && pixels[i + 2]! < 60)
          count++;
      return count;
    }, screenshot.data);
    await viewer.close();
    assert.equal(green, 0, "a password field in a frame was readable");

    await browser("navigate", { url: origin + "/many" });
    await browser("wait", { selector: "#list >>> #b69" });
    const one = await browser("inspect");
    const two = await browser("inspect", { controlOffset: 100 });
    const listed = [...controls(one), ...controls(two)];
    assert.deepEqual(
      [
        controls(one).length,
        (one.controlRange as { total: number }).total,
        new Set(listed.map((item) => item.selector)).size,
      ],
      [100, 130, 130],
    );
    assert.equal(listed.at(-1)!.text, "B69");

    const asked = Date.now();
    await browser("navigate", { url: origin + "/stuck" });
    const stuck = await browser("inspect");
    assert.match(String(stuck.body), /Page with a stuck frame/);
    assert(Date.now() - asked < 15000, "a stuck frame held up the page");

    await writeFile(
      join(tmpdir(), "lux-browser-frames.json"),
      JSON.stringify(
        {
          command: "node --test test/browser-frames.test.ts",
          page: text,
          controls: controls(first).map((item) => item.selector),
          readableSecretPixels: green,
        },
        null,
        2,
      ),
    );
  } finally {
    await runner.executor.browser?.close();
    site.closeAllConnections();
    site.close();
  }
});
