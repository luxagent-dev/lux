import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:https";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { browserCertificate } from "../src/browser-certificate.ts";
import { startBrowser } from "../src/browser-network.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { Runner } from "../src/runner.ts";
import { Store } from "./sqlite-store.ts";

test(
  "secure browser updates follow the active run",
  { timeout: 30000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "lux-browser-updates-"));
    const store = new Store(directory);
    const runner = new Runner(store);
    const executor = runner.executor;
    const browser = (executor.browser = await startBrowser());
    const original = getCACertificates();
    const credentials = browserCertificate();
    setDefaultCACertificates([credentials.cert]);
    const received: string[] = [];
    const serve = async () => {
      const site = createServer(credentials, async (req, res) => {
        let bytes = 0;
        for await (const chunk of req) bytes += chunk.length;
        received.push(`${req.method} ${req.url} ${bytes}`);
        res.writeHead(200, {
          "content-type": "text/html",
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET,POST",
          "access-control-allow-headers": "x-page",
        });
        if (req.url === "/read?drop") return res.destroy();
        if (req.url === "/read?stream") res.write("first");
        else if (req.url === "/read?short") {
          res.write("first");
          setTimeout(() => res.destroy(), 30);
        } else res.end("ok");
      });
      site.listen(0, "127.0.0.1");
      await once(site, "listening");
      t.after(() => {
        site.closeAllConnections();
        site.close();
      });
      return `https://127.0.0.1:${(site.address() as AddressInfo).port}`;
    };
    const origin = await serve();
    const api = await serve();
    const project = store.insert(
      "project",
      projectSchema.parse({ origin, allowLocal: true }),
    );
    t.after(async () => {
      await executor.close();
      setDefaultCACertificates(original);
      await rm(directory, { recursive: true, force: true });
    });
    const agent = store.insert(
      "agent",
      agentSchema.parse({
        projectId: project.id,
        name: "Updates",
        task: "Save an update.",
        strictBrowserScope: true,
        additionalOrigins: [api],
        rules: [
          { path: "/read", methods: ["GET"] },
          { path: "/save", methods: ["POST"] },
        ],
      }),
    );
    for (const step of [
      "preflight",
      "budget",
      "deadline",
      "cleaning",
      "saving",
      "closing",
      "cancelled update",
      "abort",
      "navigate",
      "close tab",
      "short answer",
      "drop",
      "frame drop",
      "frame short",
    ]) {
      await t.test(step, async () => {
        const run = await runner.startRun(agent.id);
        store.update("run", run.id, { state: "running" });
        run.state = "running";
        const identity = executor.identity(run, "browser");
        const proxy = (identity.proxy = await executor.browserProxy(
          run,
          identity,
        ));
        const context = await browser.newContext({
          proxy: { server: proxy.server, bypass: "<-loopback>" },
        });
        const page = await context.newPage();
        const save = executor.evidence.bind(executor);
        try {
          await page.goto(origin + "/read");
          received.length = 0;
          if (
            ["drop", "short answer", "frame drop", "frame short"].includes(step)
          ) {
            await context.close();
            const { page: tab } = await executor.page(run, "browser");
            await tab.goto(origin + "/read");
            const path = step.includes("drop") ? "/read?drop" : "/read?short";
            if (step.startsWith("frame")) {
              await tab.evaluate((path) => {
                const frame = document.createElement("iframe");
                frame.src = path;
                document.body.append(frame);
              }, path);
            } else {
              assert.equal(
                await tab.evaluate(
                  async (path) =>
                    fetch(path)
                      .then((r) => r.text())
                      .catch(() => "failed"),
                  path,
                ),
                "failed",
              );
            }
            const reason = path.endsWith("drop")
              ? "Connection refused"
              : "Incomplete response";
            for (
              let i = 0;
              i < 100 &&
              !store
                .forRun("event", run.id)
                .some((e) => e.message.includes(reason));
              i++
            )
              await new Promise((resolve) => setTimeout(resolve, 20));
            assert.deepEqual(identity.blocked, []);
            assert(
              store
                .forRun("event", run.id)
                .some(
                  (e) =>
                    e.message ===
                    `Browser request failed: GET ${origin}/read: ${reason}`,
                ),
              JSON.stringify(store.forRun("event", run.id)),
            );
            return;
          }
          if (["abort", "navigate", "close tab"].includes(step)) {
            await page.evaluate(async (step) => {
              const control = new AbortController();
              await fetch("/read?stream", { signal: control.signal });
              if (step === "abort") control.abort();
            }, step);
            if (step === "navigate") await page.goto(origin + "/read");
            if (step === "close tab") await page.close();
            await new Promise((resolve) => setTimeout(resolve, 150));
            assert.deepEqual(identity.blocked, []);
            assert(
              !store
                .forRun("event", run.id)
                .some((e) => e.message.includes("Incomplete response")),
            );
            return;
          }
          if (step === "preflight") {
            const result = await page.evaluate(
              async (api) =>
                (
                  await fetch(api + "/read", { headers: { "x-page": "test" } })
                ).text(),
              api,
            );
            assert.equal(result, "ok");
            assert.deepEqual(received, ["OPTIONS /read 0", "GET /read 0"]);
            const client = connect(
              Number(new URL(proxy.server).port),
              "127.0.0.1",
            );
            const host = new URL(origin).host;
            client.write(`CONNECT ${host} HTTP/1.1\r\nHost: ${host}\r\n\r\n`);
            await once(client, "data");
            client.write(Buffer.from([0, 1, 2]));
            await once(client, "close");
            assert(identity.blocked.some((message) => message.includes(host)));
            return;
          }
          await page.evaluate("window.cancelUpdate = new AbortController()");
          const send = () =>
            page.evaluate(async () => {
              try {
                return (
                  await fetch("/save", {
                    method: "POST",
                    body: new Uint8Array(1024 * 1024),
                    signal: AbortSignal.any([
                      AbortSignal.timeout(4000),
                      (window as unknown as { cancelUpdate: AbortController })
                        .cancelUpdate.signal,
                    ]),
                  })
                ).status;
              } catch {
                return 0;
              }
            });
          if (step === "cleaning") {
            assert.equal(await send(), 200);
            assert.deepEqual(received, ["POST /save 1048576"]);
            received.length = 0;
            store.update("run", run.id, { state: "cleaning" });
            assert.equal(await send(), 403);
          } else if (step === "budget") {
            Object.assign(executor.network.get(run.id)!, {
              buffered: 79_999_999,
            });
            assert.notEqual(await send(), 200);
            assert(
              identity.blocked.some((message) =>
                message.includes("transfer limit"),
              ),
            );
          } else if (step === "deadline") {
            run.deadline = Date.now() + 500;
            const result = await page.evaluate(async () => {
              const body = new ReadableStream({
                start(control) {
                  control.enqueue(new Uint8Array(8192));
                },
              });
              return fetch("/save", {
                method: "POST",
                body,
                duplex: "half",
                signal: AbortSignal.timeout(3000),
              } as RequestInit).then(
                (r) => r.status,
                (e) => e.name,
              );
            });
            assert.notEqual(result, "TimeoutError");
            assert(
              identity.blocked.some((message) =>
                message.includes("Time limit"),
              ),
            );
          } else {
            let start!: () => void, resume!: () => void;
            const pending = new Promise<void>((resolve) => {
              start = resolve;
            });
            const wait = new Promise<void>((resolve) => {
              resume = resolve;
            });
            executor.evidence = async (...args) => {
              if (args[2].method === "POST") {
                start();
                await wait;
              }
              return save(...args);
            };
            const response = send().catch(() => 0);
            await pending;
            if (step === "cancelled update")
              await page.evaluate("window.cancelUpdate.abort()");
            else store.update("run", run.id, { state: "cleaning" });
            if (step === "closing") await executor.closeRun(run.id);
            else await new Promise((resolve) => setTimeout(resolve, 650));
            resume();
            assert.notEqual(await response, 200);
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          assert.deepEqual(received, []);
        } finally {
          executor.evidence = save;
          await context.close();
          await executor.closeRun(run.id);
          store.update("run", run.id, { state: "stopped" });
        }
      });
    }
  },
);
