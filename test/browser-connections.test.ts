import assert from "node:assert/strict";
import { browserCertificate } from "../src/browser-certificate.ts";
import { once } from "node:events";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { test } from "node:test";
import { WebSocketServer } from "ws";
import { startBrowser, startBrowserProxy } from "../src/browser-network.ts";

test(
  "secure browser connections use the site certificate and support live updates",
  { timeout: 40000 },
  async (t) => {
    const browser = await startBrowser();
    const original = getCACertificates();
    const valid = browserCertificate();
    const wrongName = browserCertificate();
    const untrusted = browserCertificate();
    setDefaultCACertificates([valid.cert]);
    const checks: string[] = [];
    const events: string[] = [];
    const proxy = await startBrowserProxy(
      async (host, _port, request) => {
        assert(["127.0.0.1", "127.0.0.2"].includes(host));
        if (request) {
          checks.push(request.url.pathname);
          await request.body();
        }
        return { address: "127.0.0.1", family: 4 };
      },
      browser,
      async (message) => {
        events.push(message);
      },
    );
    t.after(async () => {
      setDefaultCACertificates(original);
      await browser.close();
      await proxy.close();
    });
    const context = await browser.newContext({
      proxy: { server: proxy.server, bypass: "<-loopback>" },
    });
    const page = await context.newPage();
    let connections = 0;
    const attempts: boolean[] = [];
    const active = new Set<import("node:net").Socket>();
    const seen = new WeakSet();
    const pending = new Set<import("node:http").ServerResponse>();
    const serve = async (credentials: typeof valid) => {
      const site = createServer(credentials, (req, res) => {
        const kept = seen.has(req.socket);
        seen.add(req.socket);
        if (req.url?.startsWith("/live?")) {
          active.add(req.socket);
          req.socket.once("close", () => active.delete(req.socket));
          const events = req.headers.accept === "text/event-stream";
          res.setHeader(
            "content-type",
            events ? "text/event-stream" : "application/x-ndjson",
          );
          res.write(events ? "data: ready\n\n" : "{}\n");
          return;
        }
        if (req.url === "/next") {
          attempts.push(kept);
          if (kept) return res.destroy();
        }
        if (req.url?.startsWith("/records?") || req.url?.startsWith("/poll?")) {
          pending.add(res);
          if (req.url.startsWith("/records?")) {
            res.setHeader("content-type", "application/x-ndjson");
            res.write("{}\n");
          }
          return;
        }
        if (req.url === "/upgrade")
          return res
            .writeHead(101, { connection: "Upgrade", upgrade: "websocket" })
            .end();
        if (req.url === "/partial" || req.url === "/short") {
          if (req.url === "/short") res.setHeader("content-length", 1000);
          res.write("part");
          setTimeout(() => res.destroy(), 30);
          return;
        }
        if (req.url === "/headers")
          return res
            .writeHead(200, { te: "gzip", "http2-settings": "fixture" })
            .end("online");
        if (req.url === "/status") return res.writeHead(999).end();
        if (req.url === "/stream") {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write("data: ready\n\n");
        } else res.end("online");
      });
      site.on("connection", () => connections++);
      const sockets = new WebSocketServer({ server: site });
      sockets.on("connection", (socket) => socket.send("connected"));
      site.listen(0, "127.0.0.1");
      await once(site, "listening");
      t.after(() => {
        for (const socket of sockets.clients) socket.terminate();
        sockets.close();
        site.closeAllConnections();
        site.close();
      });
      const host = credentials === wrongName ? "127.0.0.2" : "127.0.0.1";
      return `https://${host}:${(site.address() as AddressInfo).port}`;
    };
    const origin = await serve(valid);
    const response = await page.goto(origin, { timeout: 5000 });
    assert.equal(response?.status(), 200);
    const read = (path: string) =>
      page.evaluate(async (path) => {
        try {
          return await (
            await fetch(path, { signal: AbortSignal.timeout(2500) })
          ).text();
        } catch (error) {
          return (error as Error).name;
        }
      }, path);
    await t.test("a read can finish on a new connection", async () => {
      assert.equal(await read("/next"), "online");
      assert.deepEqual(attempts, [true, false]);
      assert.equal(checks.filter((path) => path === "/next").length, 2);
      assert.deepEqual(events, []);
    });
    const before = connections;
    await page.evaluate(async () => {
      await Promise.all(
        Array.from({ length: 32 }, async () => (await fetch("/batch")).text()),
      );
    });
    assert.equal(checks.filter((path) => path === "/batch").length, 32);
    assert(connections - before <= 6, String(connections));
    for (const path of ["/records", "/poll"])
      await t.test(path, async () => {
        try {
          await page.evaluate((path) => {
            for (let i = 0; i < 6; i++)
              void fetch(path + "?" + i).then((r) => r.text());
          }, path);
          for (let i = 0; i < 100 && pending.size < 6; i++)
            await new Promise((resolve) => setTimeout(resolve, 10));
          assert.equal(pending.size, 6);
          assert.equal(await read("/more"), "online");
        } finally {
          for (const response of pending) response.end();
          pending.clear();
        }
      });
    assert.equal(await read("/status"), "TypeError");
    assert(
      events.some(
        (message) =>
          message.includes(origin + "/status") && message.includes("999"),
      ),
    );
    assert.equal(await read("/headers"), "online");
    assert.equal(await read("/short"), "TypeError");
    assert.equal(await read("/partial"), "TypeError");
    assert.equal(await read("/upgrade"), "TypeError");
    assert(
      events.includes(`GET ${origin}/upgrade: Invalid response (HTTP 101)`),
    );
    assert.equal(
      await page.evaluate(
        () =>
          new Promise((resolve) => {
            const socket = new WebSocket(
              location.origin.replace("https:", "wss:") + "/updates",
            );
            socket.onmessage = (e) => {
              resolve(e.data);
              socket.close();
            };
            socket.onerror = () => resolve("closed");
          }),
      ),
      "connected",
    );
    assert(checks.includes("/updates"));
    await page.evaluate(async () => {
      await Promise.all(Array.from({ length: 8 }, () => fetch("/stream")));
    });
    assert.equal(checks.filter((path) => path === "/stream").length, 8);
    for (const action of ["abort", "leave", "six reads"]) {
      await t.test(action, async () => {
        const tab = await context.newPage();
        try {
          await tab.goto(origin);
          if (action === "leave") {
            await tab.evaluate(
              () =>
                new Promise<void>((resolve) => {
                  const events = new EventSource("/live?events");
                  events.onmessage = () => resolve();
                }),
            );
            assert.equal(active.size, 1);
            await tab.goto("about:blank");
          } else {
            const count = action === "abort" ? 1 : 6;
            await tab.evaluate(async (count) => {
              const controller = new AbortController();
              Object.assign(window, { controller });
              await Promise.all(
                Array.from({ length: count }, (_, i) =>
                  fetch("/live?" + i, { signal: controller.signal }),
                ),
              );
            }, count);
            assert.equal(active.size, count);
            await tab.evaluate("window.controller.abort()");
            if (count === 6) {
              const first = Date.now();
              assert.equal(await read("/following"), "online");
              assert(Date.now() - first < 800);
            }
          }
          for (let i = 0; i < 50 && active.size; i++)
            await new Promise((resolve) => setTimeout(resolve, 10));
          assert.equal(active.size, 0);
        } finally {
          await tab.close();
          for (const socket of active) socket.destroy();
          active.clear();
        }
      });
    }
    await page.close();
    for (const credentials of [wrongName, untrusted]) {
      setDefaultCACertificates(
        credentials === wrongName ? [wrongName.cert] : [],
      );
      const tab = await context.newPage();
      await assert.rejects(
        tab.goto((await serve(credentials)) + "/profile?detail=private", {
          timeout: 5000,
        }),
        /net::ERR_/,
      );
      await tab.close();
      assert(
        events.at(-1)?.includes("/profile: Certificate verification failed"),
      );
      assert(!events.at(-1)?.includes("private"));
    }
    const expired = browserCertificate(Date.now() - 3 * 86400000);
    setDefaultCACertificates([expired.cert]);
    const tab = await context.newPage();
    await assert.rejects(
      tab.goto(await serve(expired), { timeout: 5000 }),
      /net::ERR_/,
    );
  },
);
