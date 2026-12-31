import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { connect } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { WebSocketServer } from "ws";
import type { Request } from "playwright";
import { Store } from "./sqlite-store.ts";
import {
  browserRoutesRedirects,
  startBrowserProxy,
} from "../src/browser-network.ts";
import { Runner } from "../src/runner.ts";
import { canAssert, agentSchema, projectSchema } from "../src/domain.ts";

// Ways live pages can fail or escape Lux:
// 1. A long-poll that the server holds open for more than 15 seconds is cut off.
// 2. A server-sent event stream never reaches the page because Lux waits for
//    the whole body.
// 3. WebSockets are closed, so live editors never load.
// 4. A WebSocket, a background request, or a background redirect reaches a
//    private address that is not the project's own.
// 5. Background requests the browser sends itself leave no evidence.
// 6. In the hosted sandbox, Chromium rejects the egress proxy's certificate.
// 7. Every file of a page opens a new connection, which makes pages load slowly.
// 8. A file is lost because the site closed the connection it was sent on.
// 9. A write is sent on a kept connection, so Lux can't tell if it arrived.
// 10. Connections stay open after the run ends.
// 11. A WebSocket to port 80 is sent to port 443.
test("live pages work while browser traffic stays within the project's limits", async () => {
  const hits: string[] = [];
  const other = createServer((req, res) => {
    hits.push(`other ${req.method} ${req.url}`);
    res.end("private");
  });
  const otherSockets = new WebSocketServer({ server: other });
  otherSockets.on("connection", () => hits.push("other websocket"));
  await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
  const otherOrigin = `http://127.0.0.1:${(other.address() as { port: number }).port}`;
  const page = (res: ServerResponse, body: string) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><html><body>${body}</body></html>`);
  };
  const site = createServer((req, res) => {
    hits.push(`site ${req.method} ${req.url}`);
    if (req.url === "/live")
      return page(
        res,
        `<p id="poll">Waiting</p><p id="stream">Waiting</p><p id="socket">Waiting</p><p id="data">Waiting</p>
        <p id="escape">Waiting</p>
        <script>
          fetch("/poll").then(r => r.text()).then(t => { poll.textContent = t; });
          new EventSource("/event-start").onmessage = e => { stream.textContent = e.data; };
          const live = new WebSocket("ws://" + location.host + "/socket");
          live.onopen = () => live.send("ready");
          live.onmessage = e => { socket.textContent = e.data; };
          fetch("/api/data").then(r => r.json()).then(d => { data.textContent = d.value; });
          const attempts = [
            fetch("/hop").then(() => "reached", () => "blocked"),
            fetch(${JSON.stringify(otherOrigin)} + "/direct").then(() => "reached", () => "blocked"),
            new Promise(done => {
              const w = new WebSocket(${JSON.stringify(otherOrigin.replace("http", "ws"))});
              w.onopen = () => done("reached");
              w.onerror = () => done("blocked");
            }),
          ];
          Promise.all(attempts).then(r => { document.getElementById("escape").textContent = r.join(" "); });
        </script>`,
      );
    if (req.url === "/poll") {
      const timer = setTimeout(() => res.end("Poll answered"), 20000);
      return res.on("close", () => clearTimeout(timer));
    }
    if (req.url === "/event-start") {
      res.writeHead(302, { location: "/events" });
      return res.end();
    }
    if (req.url === "/events") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
      });
      res.write("data: Stream event\n\n");
      return;
    }
    if (req.url === "/api/data") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ value: "Data loaded" }));
    }
    if (req.url === "/hop") {
      res.writeHead(302, { location: otherOrigin + "/redirected" });
      return res.end();
    }
    res.writeHead(404);
    res.end();
  });
  const sockets = new WebSocketServer({ server: site, path: "/socket" });
  sockets.on("connection", (socket) =>
    socket.on("message", (message) => socket.send(`Socket said ${message}`)),
  );
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(site.address() as { port: number }).port}`;
  const store = new Store(
    await mkdtemp(join(tmpdir(), "lux-browser-network-")),
  );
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
        name: "Live page",
        task: "Use the live page.",
        rules: [{ path: "/*", methods: ["GET"] }],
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
    await browser("navigate", { url: origin + "/live" });
    await browser("wait", { selector: "#socket:text('Socket said ready')" });
    await browser("wait", { selector: "#stream:text('Stream event')" });
    await browser("wait", { selector: "#data:text('Data loaded')" });
    await browser("wait", {
      selector: "#escape:text('blocked blocked blocked')",
    });
    // The server answers the poll after 20 seconds; one wait lasts up to 10.
    for (let attempt = 0; ; attempt++) {
      try {
        await browser("wait", {
          selector: "#poll:text('Poll answered')",
          timeoutMs: 10000,
        });
        break;
      } catch (error) {
        if (attempt === 2) throw error;
      }
    }
    const live = await browser("inspect");
    assert.match(String(live.observation.body), /Poll answered/);
    assert.deepEqual(
      hits.filter((hit) => hit.startsWith("other")),
      [],
      "a private address outside the project was reached",
    );
    const evidence = store
      .list("evidence")
      .filter((item) => item.kind === "browser_network")
      .map((item) => item.observation);
    assert(
      evidence.some(
        (observation) =>
          String(observation.url).endsWith("/api/data") &&
          observation.status === 200 &&
          String(observation.body).includes("Data loaded"),
      ),
      "a background request left no evidence",
    );
    await writeFile(
      join(tmpdir(), "lux-browser-network.json"),
      JSON.stringify(
        {
          command: "node --test test/browser-network.test.ts",
          page: live.observation.body,
          privateRequests: hits.filter((hit) => hit.startsWith("other")),
          requests: hits,
        },
        null,
        2,
      ),
    );
  } finally {
    await runner.executor.browser?.close();
    sockets.close();
    otherSockets.close();
    site.closeAllConnections();
    other.closeAllConnections();
    site.close();
    other.close();
  }
});

// 203.0.113.5 is reserved for documentation. A local proxy answers for it, so
// the page has another public site and nothing leaves this computer.
test("another site's streams and long polls reach the page without the project's cookies", async () => {
  const seen: { url: string; cookie?: string }[] = [];
  const note = (req: IncomingMessage) =>
    seen.push({ url: req.url!, cookie: req.headers.cookie });
  const other = createServer((req, res) => {
    note(req);
    res.setHeader("access-control-allow-origin", "*");
    if (req.url === "/events") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      return res.write("data: Other event\n\n");
    }
    if (req.url === "/return") {
      res.writeHead(302, { location: `${address(site)}/unlisted` });
      return res.end();
    }
    const timer = setTimeout(() => res.end("Other answer"), 5000);
    res.on("close", () => clearTimeout(timer));
  });
  const site = createServer((req, res) => {
    note(req);
    res.setHeader("set-cookie", "session=fixture; Path=/; HttpOnly");
    res.setHeader("content-type", "text/html");
    res.end(`<!doctype html><p id="stream"></p><p id="poll"></p><p id="back"></p>
      <script>
        const other = new URLSearchParams(location.search).get("other");
        new EventSource(other + "/events").onmessage = e => { stream.textContent = e.data; };
        fetch(other + "/poll").then(r => r.text()).then(t => { poll.textContent = t; });
        fetch(other + "/return", { mode: "no-cors", credentials: "include" })
          .then(() => "done", () => "done").then(t => { back.textContent = t; });
      </script>`);
  });
  const proxy = createServer();
  const tunnels = new Set<Socket>();
  proxy.on("connect", (_req, client: Socket, head: Buffer) => {
    const upstream = connect((other.address() as AddressInfo).port);
    for (const socket of [client, upstream]) {
      tunnels.add(socket);
      socket.on("error", () => socket.destroy());
    }
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    upstream.write(head);
    upstream.pipe(client).pipe(upstream);
  });
  for (const server of [other, site, proxy]) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  }
  const address = (server: typeof site) =>
    `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const directory = await mkdtemp(join(tmpdir(), "lux-browser-other-"));
  const store = new Store(directory);
  const runner = new Runner(store);
  const environment = { ...process.env };
  Object.assign(process.env, {
    HTTP_PROXY: address(proxy),
    http_proxy: address(proxy),
    NO_PROXY: "127.0.0.1",
    no_proxy: "127.0.0.1",
  });
  try {
    const project = store.insert(
      "project",
      projectSchema.parse({ origin: address(site), allowLocal: true }),
    );
    const agent = store.insert(
      "agent",
      agentSchema.parse({
        mode: "first",
        projectId: project.id,
        name: "Other site",
        task: "Read the page.",
        rules: [{ path: "/", methods: ["GET"] }],
      }),
    );
    const run = await runner.startRun(agent.id);
    store.update("run", run.id, { state: "running" });
    run.state = "running";
    const browser = (action: string, args: object) =>
      runner.executor.browserAction(run, {
        identity: "browser",
        action,
        ...args,
      });
    await browser("navigate", {
      url: `${address(site)}/?other=http://203.0.113.5`,
    });
    await browser("wait", { selector: "#stream:text('Other event')" });
    await browser("wait", { selector: "#poll:text('Other answer')" });
    await browser("wait", { selector: "#back:text('done')" });
    const cookies = Object.fromEntries(
      seen.map(({ url, cookie }) => [url.split("?")[0], cookie]),
    );
    assert.deepEqual(cookies, {
      "/": undefined,
      "/events": undefined,
      "/poll": undefined,
      "/return": undefined,
      "/unlisted": undefined,
    });
  } finally {
    await runner.executor.close();
    for (const key of ["HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy"])
      if (environment[key] === undefined) delete process.env[key];
      else process.env[key] = environment[key];
    for (const socket of tunnels) socket.destroy();
    for (const server of [other, site, proxy]) {
      server.closeAllConnections();
      server.close();
    }
    await rm(directory, { recursive: true, force: true });
  }
});

test("a stream or long poll that Lux stops names the address to approve", async (t) => {
  // Shortens only the 60 seconds that a page's request may take.
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", (ms: number) =>
    timeout(ms === 60000 ? 1000 : ms),
  );
  const app = createServer((req, res) => {
    if (req.url !== "/") return;
    res.setHeader("content-type", "text/html");
    res.setHeader("set-cookie", "session=fixture; Path=/");
    res.end(`<!doctype html><p id="stream"></p><p id="reader"></p><p id="poll"></p>
      <script>
        const live = new EventSource("http://203.0.113.5:8080/events");
        live.onerror = () => { stream.textContent = "Stream stopped"; };
        new EventSource("/private-events");
        fetch("http://203.0.113.5:8080/reader", { headers: { accept: "text/event-stream" } })
          .then((answer) => "Answer " + answer.status, () => "Connection failed")
          .then((text) => { reader.textContent = text; });
        fetch("http://203.0.113.5:8080/poll").catch(() => { poll.textContent = "Poll stopped"; });
      </script>`);
  });
  // The same host on another port. It accepts requests and never answers.
  const waiting: { url?: string; cookie?: string; open: boolean }[] = [];
  const silent = createServer((req, res) => {
    const request = { url: req.url, cookie: req.headers.cookie, open: true };
    waiting.push(request);
    res.on("close", () => (request.open = false));
  });
  const proxy = createServer();
  const tunnels = new Set<Socket>();
  proxy.on("connect", (req, client: Socket, head: Buffer) => {
    const target = req.url!.endsWith(":8080") ? silent : app;
    const upstream = connect((target.address() as AddressInfo).port);
    for (const socket of [client, upstream]) {
      tunnels.add(socket);
      socket.on("error", () => socket.destroy());
    }
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    upstream.write(head);
    upstream.pipe(client).pipe(upstream);
  });
  for (const server of [app, silent, proxy]) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  }
  const directory = await mkdtemp(join(tmpdir(), "lux-browser-stopped-"));
  const store = new Store(directory);
  const runner = new Runner(store);
  const names = ["HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy"] as const;
  const environment = names.map((name) => process.env[name]);
  for (const name of names)
    process.env[name] = name.toLowerCase().startsWith("http")
      ? `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`
      : "";
  try {
    const project = store.insert(
      "project",
      projectSchema.parse({ origin: "http://203.0.113.5" }),
    );
    const agent = store.insert(
      "agent",
      agentSchema.parse({
        mode: "first",
        projectId: project.id,
        name: "Stopped requests",
        task: "Read the page.",
        rules: [{ path: "/", methods: ["GET"] }],
      }),
    );
    const run = await runner.startRun(agent.id);
    store.update("run", run.id, { state: "running" });
    run.state = "running";
    const browser = async (action: string, args: object) => {
      const { observation } = await runner.executor.browserAction(run, {
        identity: "browser",
        action,
        ...args,
      });
      return observation;
    };
    const opened = await browser("navigate", { url: "http://203.0.113.5/" });
    if (!browserRoutesRedirects()) {
      // With Playwright as published, Chromium sends reads to the other port
      // itself and the proxy leaves the cookies out. Lux has no reason to stop
      // them, so they stay open. It still stops the project's own unlisted path.
      const { page } = await runner.executor.page(run, "browser");
      await page.waitForTimeout(3000);
      assert.deepEqual(
        waiting.toSorted((a, b) => a.url!.localeCompare(b.url!)),
        ["/events", "/poll", "/reader"].map((url) => ({
          url,
          cookie: undefined,
          open: true,
        })),
      );
      assert.equal(
        await page.locator("p").allTextContents().then(String),
        ",,",
      );
      const { stopped } = await browser("inspect", {});
      assert.equal(stopped!.length, 1);
      assert.match(
        stopped![0]!,
        /add \/private-events to the agent's allowed paths/,
      );
      return;
    }
    const seen = [
      opened,
      await browser("wait", { selector: "#stream:text('Stream stopped')" }),
      // The page sees a lost connection, not an answer it could act on.
      await browser("wait", { selector: "#reader:text('Connection failed')" }),
      await browser("wait", { selector: "#poll:text('Poll stopped')" }),
    ];
    const blocked = seen.flatMap(({ blocked }) => blocked ?? []).join("\n");
    const approve =
      "To test it, add http://203.0.113.5:8080 to the agent's other approved sites.";
    assert(
      blocked.includes(
        `Lux stopped this live stream; the site did not fail. ${approve}`,
      ),
      blocked,
    );
    assert.match(blocked, /add \/private-events to the agent's allowed paths/);
    // The page keeps reconnecting. Each reason is given once, so later actions
    // are not marked as blocked, and `stopped` still explains what they show.
    const { page } = await runner.executor.page(run, "browser");
    await page.waitForTimeout(4000);
    const later = await browser("inspect", {});
    assert.deepEqual(later.blocked, []);
    const reasons = later.stopped!.join("\n");
    assert.match(reasons, /stopped this live stream.*203\.0\.113\.5:8080/);
    assert.match(reasons, /stopped this request after 60 seconds/);
    const log = JSON.stringify(store.forRun("event", run.id));
    assert.equal(log.split("stopped this live stream").length - 1, 2);
    assert(
      log.includes(
        `Lux stopped this request after 60 seconds; the site did not fail. ${approve}`,
      ),
      log,
    );

    await t.test("a changing path stops at 20 reasons", async () => {
      await page.evaluate(async () => {
        for (let n = 0; n < 40; n++)
          await fetch(`/private-${n}`, {
            headers: { accept: "text/event-stream" },
          }).catch(() => {});
      });
      await browser("inspect", {});
      // Later results stay short, and what they show can still be reported.
      const evidence = await runner.executor.browserAction(run, {
        identity: "browser",
        action: "inspect",
      });
      assert.equal(evidence.observation.stopped!.length, 20);
      assert.deepEqual(evidence.observation.blocked, []);
      assert(
        canAssert(evidence, {
          field: "body",
          operator: "contains",
          value: "Connection failed",
        }),
      );
    });
  } finally {
    await runner.executor.close();
    names.forEach((name, index) => {
      if (environment[index] === undefined) delete process.env[name];
      else process.env[name] = environment[index];
    });
    for (const socket of tunnels) socket.destroy();
    for (const server of [app, silent, proxy]) {
      server.closeAllConnections();
      server.close();
    }
    await rm(directory, { recursive: true, force: true });
  }
});

test("the bundled browser server recognizes the patched Playwright", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-browser-bundle-"));
  try {
    const outfile = join(directory, "server.cjs");
    await build({
      entryPoints: ["src/browser-network.ts"],
      outfile,
      bundle: true,
      platform: "node",
      format: "cjs",
      external: ["playwright"],
      logLevel: "silent",
    });
    const check = () =>
      execFileSync(
        process.execPath,
        [
          "-e",
          "console.log(require(process.argv[1]).browserRoutesRedirects())",
          outfile,
        ],
        { encoding: "utf8" },
      ).trim();
    for (const patched of [true, false]) {
      for (const [name, extra] of [
        ["playwright", {}],
        [
          "playwright-core",
          patched ? { luxRoutesChromiumRedirects: true } : {},
        ],
      ] as const) {
        const folder = join(directory, "node_modules", name);
        await mkdir(folder, { recursive: true });
        await writeFile(
          join(folder, "package.json"),
          JSON.stringify({
            name,
            version: "1.0.0",
            main: "index.js",
            ...extra,
          }),
        );
        await writeFile(join(folder, "index.js"), "module.exports = {};");
      }
      assert.equal(check(), String(patched));
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("background redirect destinations follow saved path and cookie rules", async () => {
  const received: (string | undefined)[] = [];
  const site = createServer((req, res) => {
    switch (req.url ?? "") {
      case "/":
        res.setHeader("content-type", "text/html");
        res.setHeader("set-cookie", "session=fixture; Path=/; HttpOnly");
        return res.end("<!doctype html><title>Browser scope</title>");
      case "/start":
        res.writeHead(302, { location: "/middle" });
        return res.end();
      case "/middle":
        res.writeHead(307, { location: "/dependency" });
        return res.end();
      case "/dependency":
        received.push(req.headers.cookie);
        res.setHeader("set-cookie", "dependency=fixture; Path=/");
        return res.end("public");
      default:
        res.writeHead(404);
        return res.end();
    }
  });
  await new Promise<void>((done) => site.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${(site.address() as { port: number }).port}`;
  const directory = await mkdtemp(join(tmpdir(), "lux-browser-redirects-"));
  const store = new Store(directory);
  const runner = new Runner(store);
  try {
    const project = store.insert(
      "project",
      projectSchema.parse({ origin, allowLocal: true }),
    );
    for (const strictBrowserScope of [true, false]) {
      const agent = store.insert(
        "agent",
        agentSchema.parse({
          mode: "first",
          projectId: project.id,
          name: strictBrowserScope ? "Strict reads" : "Public dependencies",
          task: "Load the page.",
          strictBrowserScope,
          rules: ["/", "/start", "/middle"].map((path) => ({
            path,
            methods: ["GET"],
          })),
        }),
      );
      const run = await runner.startRun(agent.id);
      store.update("run", run.id, { state: "running" });
      run.state = "running";
      const { page } = await runner.executor.page(run, "browser");
      await page.goto(origin);
      assert.equal(
        await page.evaluate(() =>
          fetch("/start").then(
            (r) => r.text(),
            () => "blocked",
          ),
        ),
        strictBrowserScope ? "blocked" : "public",
      );
      assert.deepEqual(received, strictBrowserScope ? [] : [undefined]);
      assert.deepEqual(
        (await page.context().cookies()).map((cookie) => cookie.name),
        ["session"],
      );
      await runner.executor.closeRun(run.id);
    }
  } finally {
    await runner.executor.close();
    site.closeAllConnections();
    site.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("the files of a page share connections", async () => {
  const served = new Map<Socket, number>();
  const requests: { path: string; kept: boolean }[] = [];
  const site = createServer((req, res) => {
    const path = new URL(req.url!, "http://site").pathname;
    const kept = served.has(req.socket);
    requests.push({ path, kept });
    served.set(req.socket, (served.get(req.socket) || 0) + 1);
    // A site may close a kept connection just as the next request arrives.
    if (path === "/8.js" && kept) return void req.socket.destroy();
    const file = Number(/^\/(\d+)\.js$/.exec(path)?.[1]);
    if (file) {
      res.setHeader("content-type", "text/javascript");
      return res.end(
        file < 12
          ? `import "/${file + 1}.js";`
          : `fetch("/save", { method: "POST" }).then(() => { result.textContent = "Every file loaded"; });`,
      );
    }
    res.setHeader("content-type", "text/html");
    res.end(
      '<p id="result">Waiting</p><script type="module" src="/1.js"></script>',
    );
  });
  const open = new Set<Socket>();
  site.on("connection", (socket) => {
    open.add(socket);
    socket.on("close", () => open.delete(socket));
  });
  await new Promise<void>((done) => site.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${(site.address() as { port: number }).port}`;
  const store = new Store(await mkdtemp(join(tmpdir(), "lux-connections-")));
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
        name: "Files",
        task: "Load the page.",
        rules: [{ path: "/*", methods: ["GET", "POST"], purpose: "test" }],
      }),
    );
    const run = await runner.startRun(agent.id);
    store.update("run", run.id, { state: "running" });
    run.state = "running";
    const page = await runner.executor.browserAction(run, {
      identity: "browser",
      action: "navigate",
      url: origin + "/",
    });
    assert.match(String(page.observation.body), /Every file loaded/);
    const files = requests.filter(({ path }) => path.endsWith(".js"));
    // The page, the closed connection and the write each need a new one.
    assert.equal(files.length, 13, "Only the lost file is requested again");
    assert(
      served.size <= 4,
      `${requests.length} requests opened ${served.size} connections`,
    );
    assert.deepEqual(
      requests.filter(({ path }) => path === "/save"),
      [{ path: "/save", kept: false }],
    );
    assert(open.size, "A connection is kept for the next page");
    await runner.executor.closeRun(run.id);
    for (let n = 0; open.size && n < 50; n++)
      await new Promise((done) => setTimeout(done, 20));
    assert.equal(open.size, 0, "Ending the run closes its connections");
  } finally {
    await runner.executor.browser?.close();
    site.closeAllConnections();
    site.close();
  }
});

test(
  "Chromium trusts the certificate authority the sandbox gives Node",
  { skip: process.platform !== "linux" && "Chromium uses NSS only on Linux" },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "lux-browser-trust-"));
    const certificate = join(directory, "certificate.pem"),
      key = join(directory, "key.pem");
    try {
      execFileSync(
        "openssl",
        [
          "req",
          "-x509",
          "-newkey",
          "rsa:2048",
          "-nodes",
          "-keyout",
          key,
          "-out",
          certificate,
          "-days",
          "1",
          "-subj",
          "/CN=localhost",
          "-addext",
          "subjectAltName=DNS:localhost",
        ],
        { stdio: "ignore" },
      );
      execFileSync(
        process.execPath,
        ["--dns-result-order=ipv4first", "test/browser-trust-fixture.ts"],
        {
          env: {
            ...process.env,
            NODE_EXTRA_CA_CERTS: certificate,
            LUX_TLS_KEY: key,
          },
          timeout: 60000,
          stdio: "pipe",
        },
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test("the browser proxy passes the method and URL to the request check", async () => {
  const checks: string[] = [];
  const proxy = await startBrowserProxy(async (_host, _port, request) => {
    if (request) checks.push(`${request.method} ${request.url.href}`);
    throw new Error("Fixture refuses the request");
  });
  try {
    const url = "http://127.0.0.1:8080/forms/save?id=2";
    const answer = new Promise<number | undefined>((resolve, reject) => {
      const req = httpRequest(
        proxy.server,
        { method: "POST", path: url },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on("error", reject);
      req.end();
    });
    await assert.rejects(answer, { code: "ECONNRESET" });
    assert.deepEqual(checks, [`POST ${url}`]);
  } finally {
    await proxy.close();
  }
});

test("the browser proxy records path and method decisions in run activity", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "lux-proxy-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new Store(directory);
  const runner = new Runner(store);
  const received: string[] = [];
  const site = createServer((req, res) => {
    received.push(`${req.method} ${req.url}`);
    if (req.url === "/status") return res.destroy();
    if (req.method === "OPTIONS") {
      assert(!req.headers.authorization);
      assert(!req.headers.cookie);
      assert(!req.headers["content-length"]);
      req.on("data", () => assert.fail("Expected an empty preflight"));
    }
    req.resume();
    res.writeHead(204).end();
  });
  site.listen(0, "127.0.0.1");
  await once(site, "listening");
  t.after(() => {
    site.closeAllConnections();
    site.close();
  });
  const origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  const project = store.insert(
    "project",
    projectSchema.parse({ origin, allowLocal: true }),
  );
  const agent = store.insert(
    "agent",
    agentSchema.parse({
      projectId: project.id,
      name: "Page activity",
      task: "Read and save.",
      strictBrowserScope: true,
      rules: [
        { path: "/read", methods: ["GET"] },
        { path: "/save", methods: ["POST"] },
        { path: "/update", methods: ["PUT"] },
        { path: "/status", methods: ["POST", "PUT", "PATCH", "DELETE"] },
      ],
    }),
  );
  const run = await runner.startRun(agent.id);
  store.update("run", run.id, { state: "running" });
  run.state = "running";
  const identity = runner.executor.identity(run, "browser");
  const proxy = await runner.executor.browserProxy(run, identity);
  t.after(() => proxy.close());
  const send = (
    method: string,
    path: string,
    body?: string,
    headers?: Record<string, string>,
  ) =>
    new Promise<number | undefined>((resolve, reject) => {
      const req = httpRequest(
        proxy.server,
        { method, path: origin + path, headers },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on("error", reject);
      req.end(body);
    });
  // The page sees a failed request, never an answer the site did not give.
  const refused = (...args: Parameters<typeof send>) =>
    assert.rejects(send(...args), { code: "ECONNRESET" });
  assert.equal(await send("GET", "/read"), 204);
  assert.equal(await send("POST", "/save", "saved"), 204);
  await refused("POST", "/read");
  await refused("GET", "/other?detail=private");
  const password = randomUUID();
  runner.executor.useRunAccess(project.id, {
    login: { username: "fixture", password },
  });
  await refused("PUT", "/update", password);
  assert.deepEqual(received, ["GET /read", "POST /save"]);
  const evidence = store
    .forRun("evidence", run.id)
    .filter((e) => e.kind === "browser_network");
  assert.deepEqual(evidence.map((e) => e.action.method).sort(), [
    "GET",
    "POST",
  ]);
  assert.deepEqual(runner.executor.network.get(run.id), {
    requests: 5,
    bytes: "saved".length + password.length,
  });
  const events = store
    .forRun("event", run.id)
    .map((e) => e.message)
    .filter((m) => m.startsWith("Browser request blocked:"));
  assert.equal(events.length, 3);
  assert(events.some((m) => m.includes(`POST ${origin}/read`)));
  assert(events.some((m) => m.includes(`GET ${origin}/other`)));
  assert(!events.join("").includes("private"));
  assert(!events.join("").includes(password));
  assert.equal(
    events[0],
    `Browser request blocked: Outside scope: POST ${origin}/read`,
  );
  const preflight = {
    origin,
    "access-control-request-method": "GET",
    authorization: "fixture",
    cookie: "fixture=true",
    "content-length": "4",
  };
  assert.equal(await send("OPTIONS", "/read", "data", preflight), 204);
  await refused("OPTIONS", "/save", "data", preflight);
  await refused("OPTIONS", "/other", "data", preflight);
  await refused("OPTIONS", "/read", "data", {
    ...preflight,
    origin: "http://127.0.0.1:1",
  });
  await refused("OPTIONS", "/read");
  await refused("OPTIONS", "/read", undefined, {
    "access-control-request-method": "GET",
  });
  assert.deepEqual(received.slice(2), ["OPTIONS /read"]);
  assert.equal(await send("POST", "/save", "ready"), 204);
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    await assert.rejects(
      send(method, "/status", "saved", { "content-length": "5" }),
      {
        code: "ECONNRESET",
      },
    );
    assert(
      identity.blocked.includes(
        `${method} ${origin}/status: Connection refused`,
      ),
    );
    assert.equal(
      received.filter((entry) => entry === method + " /status").length,
      1,
    );
  }
  store.update("run", run.id, { state: "cleaning" });
  await refused("POST", "/save", "done");
  assert.deepEqual(
    received.slice(3).filter((entry) => entry.endsWith("/save")),
    ["POST /save"],
  );
  assert.equal(store.get("run", run.id).actions, 0);
});

test("a public dependency has a separate session and one transfer record", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "lux-browser-dependency-"));
  const store = new Store(directory);
  const runner = new Runner(store);
  const project = store.insert(
    "project",
    projectSchema.parse({ origin: "http://127.0.0.1", allowLocal: true }),
  );
  const agent = store.insert(
    "agent",
    agentSchema.parse({
      projectId: project.id,
      name: "Public read",
      task: "Load the page.",
    }),
  );
  const run = await runner.startRun(agent.id);
  store.update("run", run.id, { state: "running" });
  run.state = "running";
  const identity = runner.executor.identity(run, "reader");
  const proxy = await runner.executor.browserProxy(run, identity);
  const received: string[] = [];
  const local = createServer();
  local.on("connect", (_req, socket) => {
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    socket.once("data", (data) => {
      received.push(data.toString());
      socket.end(
        "HTTP/1.1 200 OK\r\nSet-Cookie: fixture=yes\r\nContent-Length: 4\r\n\r\ndata",
      );
    });
  });
  local.listen(0, "127.0.0.1");
  await once(local, "listening");
  const env = { ...process.env };
  t.after(async () => {
    for (const name of ["HTTP_PROXY", "NO_PROXY", "no_proxy"])
      if (env[name] === undefined) delete process.env[name];
      else process.env[name] = env[name];
    await proxy.close();
    local.close();
    await rm(directory, { recursive: true, force: true });
  });
  process.env.HTTP_PROXY = `http://127.0.0.1:${(local.address() as AddressInfo).port}`;
  process.env.NO_PROXY = process.env.no_proxy = "127.0.0.1";
  const url = "http://203.0.113.5/data";
  const read = () =>
    new Promise<string[] | undefined>((resolve, reject) => {
      const req = httpRequest(
        proxy.server,
        {
          path: url,
          headers: { cookie: "fixture=yes", authorization: "fixture" },
        },
        (res) => {
          res.on("end", () => resolve(res.headers["set-cookie"]));
          res.resume();
        },
      );
      req.on("error", reject);
      req.end();
    });
  const cookies = await read();
  assert.equal(received.length, 1);
  assert.doesNotMatch(received[0]!, /cookie:|authorization:/i);
  assert.equal(cookies, undefined);
  const network = runner.executor.network.get(run.id)!;
  assert.equal(network.bytes, 4);
  assert.equal(network.requests, 1);
  identity.forwarding.add({ url: () => url, method: () => "GET" } as Request);
  network.requests++;
  await read();
  assert.equal(network.requests, 2);
  assert.equal(network.bytes, 8);
  assert.equal(
    store.forRun("evidence", run.id).filter((e) => e.kind === "browser_network")
      .length,
    1,
  );
});

test("browser reads share a connection only for the same checked site and identity", async (t) => {
  const active = new Set<Socket>();
  const requests: Socket[] = [];
  const server = () => {
    const site = createServer((req, res) => {
      requests.push(req.socket);
      res.end("ok");
    });
    site.on("connection", (socket) => {
      active.add(socket);
      socket.on("close", () => active.delete(socket));
    });
    t.after(() => {
      site.closeAllConnections();
      site.close();
    });
    return site;
  };
  const first = server();
  first.listen(0, "127.0.0.1");
  await once(first, "listening");
  const port = (first.address() as AddressInfo).port;
  const second = server();
  second.listen(port, "::1");
  await once(second, "listening");
  let checks = 0;
  let pin = { address: "127.0.0.1", family: 4 };
  const check = async () => {
    checks++;
    return pin;
  };
  const a = await startBrowserProxy(check),
    b = await startBrowserProxy(check);
  t.after(async () => {
    await a.close();
    await b.close();
  });
  const send = (proxy = a, host = "localhost", method = "GET") =>
    new Promise<void>((resolve, reject) => {
      const req = httpRequest(
        proxy.server,
        { path: `http://${host}:${port}/read`, method },
        (res) => {
          res.resume();
          res.on("end", resolve);
        },
      );
      req.on("error", reject);
      req.end();
    });
  await send();
  await send();
  assert.equal(requests[0], requests[1]);
  await send(b);
  await send(a, "127.0.0.1");
  await send(a, "localhost", "POST");
  pin = { address: "::1", family: 6 };
  await send();
  assert.equal(checks, 6);
  assert.equal(requests.length, 6);
  assert.equal(new Set(requests).size, 5);
  assert.equal(requests[5]!.localAddress, "::1");
  const closed = Array.from(active, (socket) => once(socket, "close"));
  await Promise.all([a.close(), b.close(), ...closed]);
  assert.equal(active.size, 0);
});

test("a browser tunnel keeps the port the page asked for", async () => {
  const checks: [string, number][] = [];
  const proxy = await startBrowserProxy(async (hostname, port) => {
    checks.push([hostname, port]);
    throw new Error("Fixture blocks all outbound traffic");
  });
  try {
    for (const authority of ["app.example:80", "app.example:443", "[::1]:80"]) {
      const socket = connect(Number(new URL(proxy.server).port), "127.0.0.1");
      const reply = new Promise<string>((resolve, reject) => {
        socket.once("data", (data) => resolve(String(data)));
        socket.once("error", reject);
      });
      socket.write(
        `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`,
      );
      assert.match(await reply, /^HTTP\/1\.1 403 /);
      socket.destroy();
    }
    assert.deepEqual(checks, [
      ["app.example", 80],
      ["app.example", 443],
      ["::1", 80],
    ]);
  } finally {
    await proxy.close();
  }
});
