import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { Runner } from "../src/runner.ts";
import { Store } from "./sqlite-store.ts";

async function visit(script: string, leave?: "close", api?: string) {
  const hits: string[] = [];
  const site = createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    if (api && req.url === "/listed/topic.js") {
      res.writeHead(200, { "content-type": "text/javascript" });
      return res.end(`onconnect = ({ports}) => fetch("${api}/listed/topic", {headers: {"x-page":"worker"}})
        .then(r => r.text()).then(text => ports[0].postMessage(text), () => ports[0].postMessage("failed"));`);
    }
    if (req.url === "/listed/hop" || req.url === "/listed/listed-hop") {
      const location = req.url === "/listed/hop" ? "/other" : "/listed/data";
      return res.writeHead(302, { location }).end();
    }
    res.writeHead(200, {
      "content-type": "text/html",
      "set-cookie": "session=fixture; Path=/; HttpOnly",
    });
    res.end(`<!doctype html><a id="next" href="/listed/next">Next</a>
      <output id="answer"></output><script>
      if (location.pathname === "/listed/page") { ${script} }</script>`);
  });
  site.listen(0, "127.0.0.1");
  await once(site, "listening");
  const origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  const directory = await mkdtemp(join(tmpdir(), "lux-page-rules-"));
  const store = new Store(directory);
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
        name: "Page rules",
        task: "Use the listed pages.",
        strictBrowserScope: true,
        additionalOrigins: api ? [api] : [],
        rules: [{ path: "/listed/*", methods: ["GET", "POST"] }],
      }),
    );
    const run = await runner.startRun(agent.id);
    store.update("run", run.id, { state: "running" });
    run.state = "running";
    const browser = (action: string, args = {}) =>
      runner.executor.browserAction(run, {
        identity: "browser",
        action,
        ...args,
      });
    await browser("navigate", { url: origin + "/listed/page" });
    const { page } = await runner.executor.page(run, "browser");
    await page.waitForTimeout(700);
    const answer = await page.locator("#answer").textContent();
    if (leave === "close") await page.close();
    await new Promise((resolve) => setTimeout(resolve, 700));
    return { hits, answer };
  } finally {
    await runner.executor.browser?.close();
    site.closeAllConnections();
    site.close();
    await rm(directory, { recursive: true, force: true });
  }
}

const reached = (hits: string[]) =>
  hits.filter((hit) => hit.endsWith(" /other"));

test("a page and a shared worker read from a second approved origin", async () => {
  const received: string[] = [];
  const api = createServer((req, res) => {
    received.push(`${req.method} ${req.url}`);
    res.writeHead(200, {
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "x-page",
      "access-control-allow-methods": "GET",
    });
    res.end("ok");
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  const origin = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  try {
    const { answer } = await visit(
      `
      const worker = new SharedWorker("/listed/topic.js");
      Promise.all([
        fetch("${origin}/listed/page", {headers: {"x-page":"page"}}).then(r=>r.text()).catch(()=>"failed"),
        new Promise(resolve => worker.port.onmessage = event => resolve(event.data))
      ]).then(results => document.querySelector("#answer").textContent = results.join(" "));
    `,
      undefined,
      origin,
    );
    assert.deepEqual(received.filter((r) => r.startsWith("GET")).sort(), [
      "GET /listed/page",
      "GET /listed/topic",
    ]);
    assert(received.includes("OPTIONS /listed/topic"));
    assert.equal(answer, "ok ok");
  } finally {
    api.closeAllConnections();
    api.close();
  }
});

test("a page can send a final update on an allowed path", async () => {
  const { hits } = await visit(
    `addEventListener("pagehide", () => navigator.sendBeacon("/listed/final", "saved"));`,
    "close",
  );
  assert(hits.includes("POST /listed/final"));
});

test(
  "a background request follows a redirect to an allowed path",
  { timeout: 40_000 },
  async () => {
    const { hits, answer } = await visit(
      `fetch("/listed/listed-hop", { keepalive: true }).then(() => { document.querySelector("#answer").textContent = "answered"; });`,
    );
    assert(hits.includes("GET /listed/data"));
    assert.equal(answer, "answered");
  },
);

test(
  "a background request ends at a redirect to another path",
  { timeout: 40_000 },
  async () => {
    const { hits, answer } = await visit(
      `fetch("/listed/hop", { keepalive: true }).catch(() => { document.querySelector("#answer").textContent = "ended"; });`,
      "close",
    );
    assert(hits.includes("GET /listed/hop"));
    assert.deepEqual(reached(hits), []);
    assert.equal(answer, "ended");
  },
);

test(
  "a beacon sent while the page is open follows the allowed paths",
  { timeout: 40_000 },
  async () => {
    const { hits } = await visit(
      `navigator.sendBeacon("/listed/saved", "saved"); navigator.sendBeacon("/other", "saved");`,
    );
    assert(hits.includes("POST /listed/saved"));
    assert.deepEqual(reached(hits), []);
  },
);
