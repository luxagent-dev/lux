import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import { connect } from "node:net";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { Store } from "./sqlite-store.ts";
import { startBrowserProxy } from "../src/browser-network.ts";
import { Runner } from "../src/runner.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";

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
