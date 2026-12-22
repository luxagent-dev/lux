import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./sqlite-store.ts";
import { Runner } from "../src/runner.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { toolActivity } from "../src/activity.ts";

// Ways using a map, a drawing area, or drag and drop can fail or escape Lux:
// 1. A click lands somewhere other than the point seen in the screenshot.
// 2. A point outside the window is accepted and quietly does nothing.
// 3. A selector and a point are both given, and one is silently ignored.
// 4. A drag jumps to its end, so a slider or drawing area misses the movement.
// 5. The mouse button stays down after a drag fails.
// 6. Browser drag and drop events never fire.
// 7. A click or drag at a point reaches another site's embedded frame.
// 8. Double-click arrives as one click.
// 9. Back is unavailable, or reports success when there is no earlier page.
// 10. The activity log names a control for a click that had none.
// 11. Scrolling to a drag's end moves its start, so it picks up something else.
const pages: Record<string, string> = {
  "/": `<style>body{margin:0}canvas{position:absolute;left:40px;top:100px}
      #item,#box{position:absolute;top:450px;width:80px;height:40px;background:#ccc}
      #item{left:40px}#box{left:300px}iframe{position:absolute;border:0;height:80px;width:200px}</style>
    <p id="log"></p><canvas width="400" height="300"></canvas>
    <div id="item" draggable="true">Item</div><div id="box">Box</div>
    <iframe id="game" src="/game" style="left:500px;top:100px"></iframe>
    <iframe id="ads" src="https://ads.example/" style="left:500px;top:300px"></iframe>
    <script>
      const canvas = document.querySelector("canvas"); let moves = 0, down = false;
      const at = e => Math.round(e.offsetX) + "," + Math.round(e.offsetY);
      const say = text => { log.textContent += text + " "; };
      canvas.onmousedown = e => { down = true; moves = 0; say("down:" + at(e)); };
      canvas.onmousemove = () => { if (down) moves++; };
      canvas.onmouseup = e => { down = false; say("up:" + at(e) + (moves > 4 ? ":moved" : "")); };
      canvas.ondblclick = e => say("double:" + at(e));
      box.ondragover = e => e.preventDefault();
      box.ondrop = () => say("dropped");
    </script>`,
  "/game": `<style>body{margin:0}</style><div style="height:80px" onclick="this.textContent='Hit ' + event.offsetX + ',' + event.offsetY">Aim</div>`,
  "/second": `<h1>Second page</h1>`,
  "/long": `<style>body{margin:0;height:3000px}div{position:absolute;left:40px;width:80px;height:40px;background:#ccc}</style>
    <p id="log"></p><div id="card" draggable="true" style="top:300px">Card</div>
    <div id="near" style="top:750px">Near</div><div id="far" style="top:2500px">Far</div>
    <script>near.ondragover = e => e.preventDefault(); near.ondrop = () => { log.textContent = "dropped near"; };</script>`,
};

test("agents can use maps, drawing areas, and drag and drop", async () => {
  const site = createServer((req, res) => {
    const body = pages[req.url || ""];
    res.writeHead(body ? 200 : 404, { "content-type": "text/html" });
    res.end(`<!doctype html><html><body>${body || ""}</body></html>`);
  });
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(site.address() as { port: number }).port}`;
  const store = new Store(await mkdtemp(join(tmpdir(), "lux-browser-point-")));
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
        name: "Pointer",
        task: "Use the map.",
        rules: [{ path: "/*", methods: ["GET"] }],
      }),
    );
    const run = await runner.startRun(agent.id);
    store.update("run", run.id, { state: "running" });
    run.state = "running";
    const act = (action: string, args = {}) =>
      runner.executor.browserAction(run, {
        identity: "browser",
        action,
        ...args,
      });
    const browser = async (action: string, args = {}) =>
      (await act(action, args)).observation;
    const text = async () => String((await browser("inspect")).body);

    await browser("inspect");
    let adClicks = 0;
    await runner.executor
      .browser!.contexts()[0]!
      .route("https://ads.example/**", (route) => {
        if (route.request().url().endsWith("/clicked")) adClicks++;
        return route.fulfill({
          contentType: "text/html",
          body: `<body style="margin:0"><div style="height:80px" onmousedown="fetch('/clicked')">Buy</div>`,
        });
      });
    await browser("navigate", { url: origin + "/" });
    await browser("resize", { width: 1000, height: 600 });

    const clicked = await act("click", { x: 140, y: 150 });
    assert.match(String(clicked.observation.body), /down:100,50 up:100,50/);
    const activity = toolActivity(run, "browser", {
      success: true,
      output: JSON.stringify(clicked),
    }).message;
    assert.equal(activity, "Clicked a point on /");
    await browser("double_click", { x: 60, y: 120 });
    assert.match(await text(), /double:20,20/);

    await browser("drag", { x: 100, y: 200, toX: 300, toY: 250 });
    assert.match(await text(), /down:60,100 up:260,150:moved/);
    await browser("drag", { selector: "#item", toSelector: "#box" });
    assert.match(await text(), /dropped/);

    await browser("click", { x: 510, y: 110 });
    assert.match(await text(), /Hit 10,10/);
    for (const [action, args] of [
      ["click", { x: 550, y: 330 }],
      ["double_click", { x: 550, y: 330 }],
      ["drag", { x: 550, y: 330, toX: 100, toY: 200 }],
      ["drag", { x: 100, y: 200, toX: 550, toY: 330 }],
    ] as const)
      await assert.rejects(browser(action, args), /outside this test's scope/);
    assert.equal(adClicks, 0, "a point reached another site's frame");

    await assert.rejects(browser("click", { x: 1200, y: 10 }), /window/);
    await assert.rejects(browser("click", { x: 10 }), /both x and y/);
    await assert.rejects(browser("click"), /selector or a point/);
    await assert.rejects(
      browser("click", { selector: "#item", x: 10, y: 10 }),
      /not both/,
    );
    await assert.rejects(browser("drag", { x: 100, y: 200 }), /end/);
    // A refused drag must leave the mouse up, so the next click is a plain one.
    await browser("click", { x: 90, y: 160 });
    assert.match(await text(), /down:50,60 up:50,60\s/);
    const log = await text();

    await browser("navigate", { url: origin + "/second" });
    const back = await browser("back");
    assert.equal(back.url, origin + "/");
    await assert.rejects(browser("back"), /no earlier page/);
    assert.match(await text(), /Item/);

    await browser("navigate", { url: origin + "/long" });
    await browser("drag", { selector: "#card", toSelector: "#near" });
    assert.match(await text(), /dropped near/);
    await assert.rejects(
      browser("drag", { selector: "#card", toSelector: "#far" }),
      /outside the window/,
    );
    await writeFile(
      join(tmpdir(), "lux-browser-pointer.json"),
      JSON.stringify(
        { command: "node --test test/browser-pointer.test.ts", log, activity },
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
