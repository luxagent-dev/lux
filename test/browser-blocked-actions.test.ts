// A real browser. Ways an action that can't be done can waste a run:
// 1. A missing element is waited for twice.
// 2. The agent can't tell a missing element from a disabled, hidden or covered
//    one, or gets a long log instead of the reason.
// 3. Nothing names what covers the element, so a real layout bug goes unseen.
//    A dialog's backdrop has no name, so the agent can't tell a dialog is open.
// 4. An element that appears or becomes usable in time is given up on.
// 5. An unclear selector loses the list of elements it matched.
// 6. The message repeats text that the agent typed.
// 7. An action that was carried out, but then stalled, is called blocked.
// 8. The message names a dialog that the page marks as private.
// 9. An element inside a frame is called missing, so the agent waits for it
//    again and again. A frame of another site must stay closed.
// 10. A failed wait can't be told apart: missing, hidden or still there.
// 11. A control that can't be used is waited for long after the page is ready.
// 12. A click that opens a slow page is called blocked, although it worked.
// 13. A link that is on the page fails with a raw timeout, because a busy page
//     took over two seconds to answer while Lux checked if it opens a new tab.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./sqlite-store.ts";
import { Runner } from "../src/runner.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";

const style = `class="${"flex items-center rounded-lg px-3 text-base ".repeat(12)}"`;
const page = (other: string) => `<!doctype html><title>Shop</title>
  <button id="off" disabled ${style}>Save</button>
  <input id="locked" aria-label="Code" disabled ${style}>
  <button id="ghost" style="display:none">Ghost</button>
  <button class="twin">One</button><button class="twin">Two</button>
  <div style="position:relative;width:300px;height:80px">
    <button id="under" ${style}>Pay</button>
    <div id="sheet" role="dialog" aria-label="Cookie notice" ${style}
      style="position:absolute;inset:0;background:#fff"><b>Cookies</b></div>
  </div>
 <a id="slow" href="/slow">Orders</a>
  <a id="tab" href="/tab" target="_blank" onclick="event.preventDefault()">Help</a>
  <a id="busy" href="/help" target="_blank">Busy help</a>
  <button id="open" onclick="portal.hidden = false">Edit</button>
  <div id="portal" hidden>
    <div role="presentation" aria-hidden="true" style="position:fixed;inset:0;background:#0008"></div>
    <div role="dialog" aria-labelledby="heading" style="position:fixed;left:400px;top:300px;background:#fff">
      <h2 id="heading">Project settings</h2><button onclick="portal.hidden = true">Close</button></div>
  </div>
  <iframe srcdoc="<button id=start>Start</button><iframe id=inner srcdoc='<b id=deep>Deep</b>'></iframe>"></iframe>
  <iframe id="ad" src="${other}"></iframe>
  <button id="soon" disabled onclick="done.textContent='Sent'">Send</button><p id="done"></p>
  <script>
    setTimeout(() => { soon.disabled = false; }, 1500);
    setTimeout(() => {
      const late = document.createElement("button");
      late.id = "late"; late.textContent = "Late";
      late.onclick = () => { done.textContent = "Late worked"; };
      document.body.append(late);
    }, 3000);
  </script>`;

test("an action that can't be done says why, after one wait", async () => {
  const site = createServer((req, res) => {
    const send = (body: string) =>
      res.writeHead(200, { "content-type": "text/html" }).end(body);
    if (req.url === "/slow") setTimeout(() => send("Your orders"), 9000);
    else if (req.url === "/help") send("Help page");
    else send(page(other));
  });
  const ad = createServer((_req, res) => {
    res
      .writeHead(200, { "content-type": "text/html" })
      .end("<button id=promo>Promo</button>");
  });
  await new Promise<void>((resolve) => ad.listen(0, "127.0.0.1", resolve));
  const other = `http://127.0.0.1:${(ad.address() as { port: number }).port}/`;
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(site.address() as { port: number }).port}`;
  const store = new Store(await mkdtemp(join(tmpdir(), "lux-blocked-")));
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
        name: "Blocked",
        task: "Use the shop.",
        rules: [{ path: "/*", methods: ["GET"] }],
      }),
    );
    const run = await runner.startRun(agent.id);
    store.update("run", run.id, { state: "running" });
    run.state = "running";
    const browser = async (action: string, args = {}, identity = "browser") =>
      (
        await runner.executor.browserAction(run, {
          identity,
          action,
          ...args,
        })
      ).observation;
    const results: { case: string; ms: number; message: string }[] = [];
    const refused = async (
      name: string,
      action: string,
      args: object,
      identity = name,
    ) => {
      const from = Date.now();
      let message = "";
      await assert.rejects(browser(action, args, identity), (error: Error) => {
        message = error.message;
        return true;
      });
      results.push({ case: name, ms: Date.now() - from, message });
      return message;
    };

    await browser("navigate", { url: origin + "/" });
    const soon = await browser("click", { selector: "#soon" });
    assert.match(String(soon.body), /Sent/, "waits until it is enabled");
    const late = await browser("click", { selector: "#late" });
    assert.match(String(late.body), /Late worked/, "waits until it appears");
    await browser("navigate", { url: origin + "/" }, "busy");
    await runner.executor
      .browser!.contexts()
      .at(-1)!
      .pages()[0]!
      .evaluate(() => {
        // The page answers only between its five one-second tasks.
        const work = (left: number) => {
          for (const end = Date.now() + 1000; Date.now() < end;);
          if (left > 1) setTimeout(work, 0, left - 1);
        };
        setTimeout(work, 0, 5);
      });
    const helped = await browser("click", { selector: "#busy" }, "busy");
    assert.match(String(helped.body), /Help page/, "waits for a busy page");

    // Each case waits several seconds. In browser sessions of their own, the
    // cases wait at the same time.
    const cases = [
      ["missing", "click", { selector: "#gone" }],
      ["disabled", "click", { selector: "#off" }],
      ["covered", "click", { selector: "#under" }],
      ["hidden", "hover", { selector: "#ghost" }],
      ["typed", "fill", { selector: "#locked", value: "typed-text-1234" }],
      ["unclear", "click", { selector: ".twin" }],
      ["noTab", "click", { selector: "#tab" }],
      ["behind", "click", { selector: "#open" }],
      ["unnamed", "click", { selector: "#open" }],
    ] as const;
    for (const [name] of cases) {
      await browser("navigate", { url: origin + "/" }, name);
      if (name === "behind" || name === "unnamed")
        await browser("click", { selector: "#open" }, name);
      if (name === "unnamed")
        await runner.executor
          .browser!.contexts()
          .at(-1)!
          .pages()[0]!
          .evaluate(() =>
            document
              .querySelector("#portal [role=dialog]")!
              .setAttribute("data-private", ""),
          );
    }
    const messages: Record<string, string> = {};
    // The short waits share one session, while the long cases run beside them.
    const waits = async () => {
      await browser("navigate", { url: origin + "/" });
      for (const [name, action, args] of [
        ["framed", "click", { selector: "#start" }],
        ["framedWait", "wait", { selector: "#start" }],
        ["deepWait", "wait", { selector: "#deep" }],
        ["otherSite", "wait", { selector: "#promo" }],
        ["missingWait", "wait", { selector: "#gone" }],
        ["hiddenWait", "wait", { selector: "#ghost" }],
        ["stillThere", "wait", { selector: "#open", state: "hidden" }],
      ] as const)
        messages[name] = await refused(
          name,
          action,
          action === "wait" ? { ...args, timeoutMs: 500 } : args,
          "browser",
        );
    };
    const slowPage = async () => {
      await browser("navigate", { url: origin + "/" }, "slow");
      return browser("click", { selector: "#slow" }, "slow");
    };
    const [opened] = await Promise.all([
      slowPage(),
      waits(),
      ...cases.map(async ([name, action, args]) => {
        messages[name] = await refused(name, action, args);
      }),
    ]);
    await mkdir("test-results", { recursive: true });
    await writeFile(
      "test-results/browser-blocked-actions.json",
      JSON.stringify(
        {
          command: "node --test test/browser-blocked-actions.test.ts",
          results: results.map((r) => ({ ...r, characters: r.message.length })),
        },
        null,
        2,
      ),
    );
    assert.match(String(opened.body), /Your orders/);
    assert.match(messages.missing!, /#gone.*nothing on the page matches/i);
    assert.match(messages.disabled!, /#off.*disabled/i);
    assert.match(messages.covered!, /#under.*covered by.*Cookie notice/i);
    assert.match(messages.behind!, /#open.*open dialog "Project settings"/);
    assert.match(messages.unnamed!, /#open.*an open dialog/);
    assert.doesNotMatch(messages.unnamed!, /Project settings/);
    assert.match(messages.hidden!, /#ghost.*not visible/i);
    assert.match(messages.typed!, /#locked.*disabled/i);
    assert.doesNotMatch(messages.typed!, /typed-text-1234/);
    const first = ":nth-match(iframe, 1) >>> ";
    assert(messages.framed!.includes(first + "#start"), messages.framed);
    assert(messages.framedWait!.includes(first + "#start"));
    assert(messages.deepWait!.includes(first + "#inner >>> #deep"));
    assert.match(messages.otherSite!, /#promo.*nothing on the page matches/i);
    assert.doesNotMatch(messages.otherSite!, />>>/);
    assert.match(messages.missingWait!, /#gone.*nothing on the page matches/i);
    assert.match(messages.hiddenWait!, /#ghost.*not visible/i);
    assert.match(messages.stillThere!, /#open.*still visible/i);
    assert.match(messages.noTab!, /popup/);
    assert.doesNotMatch(messages.noTab!, /not found|disabled|covered|visible/);
    assert.match(
      messages.unclear!,
      /strict mode violation[\s\S]*One[\s\S]*Two/,
    );
    for (const { case: name, ms, message } of results) {
      // This link was clicked. Only the new tab it promised never came.
      const limit = name === "noTab" ? 11000 : 4000;
      assert(ms < limit, `${name} took ${ms} ms`);
      if (name !== "unclear")
        assert(message.length < 400, `${name}: ${message.length} characters`);
    }
  } finally {
    await runner.executor.browser?.close();
    site.closeAllConnections();
    site.close();
    ad.closeAllConnections();
    ad.close();
  }
});
