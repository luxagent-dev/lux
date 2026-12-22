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
const page = `<!doctype html><title>Shop</title>
  <button id="off" disabled ${style}>Save</button>
  <input id="locked" aria-label="Code" disabled ${style}>
  <button id="ghost" style="display:none">Ghost</button>
  <button class="twin">One</button><button class="twin">Two</button>
  <div style="position:relative;width:300px;height:80px">
    <button id="under" ${style}>Pay</button>
    <div id="sheet" role="dialog" aria-label="Cookie notice" ${style}
      style="position:absolute;inset:0;background:#fff"><b>Cookies</b></div>
  </div>
  <a id="tab" href="/tab" target="_blank" onclick="event.preventDefault()">Help</a>
  <button id="open" onclick="portal.hidden = false">Edit</button>
  <div id="portal" hidden>
    <div role="presentation" aria-hidden="true" style="position:fixed;inset:0;background:#0008"></div>
    <div role="dialog" aria-labelledby="heading" style="position:fixed;left:400px;top:300px;background:#fff">
      <h2 id="heading">Project settings</h2><button onclick="portal.hidden = true">Close</button></div>
  </div>
  <button id="soon" disabled onclick="done.textContent='Sent'">Send</button><p id="done"></p>
  <script>
    setTimeout(() => { soon.disabled = false; }, 3000);
    setTimeout(() => {
      const late = document.createElement("button");
      late.id = "late"; late.textContent = "Late";
      late.onclick = () => { done.textContent = "Late worked"; };
      document.body.append(late);
    }, 6000);
  </script>`;

test("an action that can't be done says why, after one wait", async () => {
  const site = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" }).end(page);
  });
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
    const browser = async (action: string, args = {}) =>
      (
        await runner.executor.browserAction(run, {
          identity: "browser",
          action,
          ...args,
        })
      ).observation;
    // How long the browser waits for an element. Lux sets 8 seconds.
    let wait = 8000;
    const results: {
      case: string;
      ms: number;
      wait: number;
      message: string;
    }[] = [];
    const refused = async (name: string, action: string, args: object) => {
      const from = Date.now();
      let message = "";
      await assert.rejects(browser(action, args), (error: Error) => {
        message = error.message;
        return true;
      });
      results.push({ case: name, ms: Date.now() - from, wait, message });
      return message;
    };

    await browser("navigate", { url: origin + "/" });
    const soon = await browser("click", { selector: "#soon" });
    assert.match(String(soon.body), /Sent/, "waits until it is enabled");
    const late = await browser("click", { selector: "#late" });
    assert.match(String(late.body), /Late worked/, "waits until it appears");

    const missing = await refused("missing", "click", { selector: "#gone" });
    // One case at full length proves the real limit. A shorter wait in the
    // others keeps the whole test inside the suite's 60 seconds.
    wait = 3000;
    runner.executor.browser!.contexts()[0]!.pages()[0]!.setDefaultTimeout(wait);
    const disabled = await refused("disabled", "click", { selector: "#off" });
    const covered = await refused("covered", "click", { selector: "#under" });
    const hidden = await refused("hidden", "hover", { selector: "#ghost" });
    const typed = await refused("disabled field", "fill", {
      selector: "#locked",
      value: "typed-text-1234",
    });
    const unclear = await refused("unclear", "click", { selector: ".twin" });
    const noTab = await refused("no new tab", "click", { selector: "#tab" });
    await browser("click", { selector: "#open" });
    const behind = await refused("behind a dialog", "click", {
      selector: "#open",
    });
    await runner.executor
      .browser!.contexts()[0]!
      .pages()[0]!
      .evaluate(() =>
        document
          .querySelector("#portal [role=dialog]")!
          .setAttribute("data-private", ""),
      );
    const unnamed = await refused("behind a private dialog", "click", {
      selector: "#open",
    });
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
    assert.match(missing, /#gone.*nothing on the page matches/i);
    assert.match(disabled, /#off.*disabled/i);
    assert.match(covered, /#under.*covered by.*Cookie notice/i);
    assert.match(behind, /#open.*open dialog "Project settings"/);
    assert.match(unnamed, /#open.*an open dialog/);
    assert.doesNotMatch(unnamed, /Project settings/);
    assert.match(hidden, /#ghost.*not visible/i);
    assert.match(typed, /#locked.*disabled/i);
    assert.doesNotMatch(typed, /typed-text-1234/);
    assert.match(noTab, /popup/);
    assert.doesNotMatch(noTab, /not found|disabled|covered|visible/);
    assert.match(unclear, /strict mode violation[\s\S]*One[\s\S]*Two/);
    for (const { case: name, ms, wait, message } of results) {
      // Waiting twice would take at least 3 seconds more than one wait.
      assert(ms < wait + 3000, `${name} took ${ms} ms`);
      if (name !== "unclear")
        assert(message.length < 400, `${name}: ${message.length} characters`);
    }
  } finally {
    await runner.executor.browser?.close();
    site.closeAllConnections();
    site.close();
  }
});
