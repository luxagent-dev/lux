import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer as http, type RequestListener } from "node:http";
import { createServer as https } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { browserCertificate } from "../src/browser-certificate.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { Runner } from "../src/runner.ts";
import { Store } from "./sqlite-store.ts";

const sockets = {
  "page socket": "new WebSocket(W)",
  "worker socket": 'new Worker("/script/socket")',
  "shared worker socket": 'new SharedWorker("/script/socket")',
};
const actions = {
  ...sockets,
  "background redirect": 'fetch("/page/hop",{keepalive:true}).catch(()=>{})',
  "final read": "onpagehide=()=>fetch(T,{keepalive:true})",
  "final update":
    'onpagehide=()=>fetch(T,{method:"POST",body:"saved",keepalive:true})',
  "final beacon": 'onpagehide=()=>navigator.sendBeacon(T,"saved")',
  "nested worker": 'new Worker("/script/nested")',
  "shared worker read": 'new SharedWorker("/script/read")',
  "shared worker update": 'new SharedWorker("/script/write")',
  "shared worker events": 'new SharedWorker("/script/events")',
  "shared worker script": 'new SharedWorker("/script/import")',
  "scheduled update":
    'fetchLater(T,{method:"POST",body:"saved",activateAfter:0})',
  "file download":
    'const a=document.createElement("a");a.href=T;a.download="fixture";document.body.append(a);a.click()',
  "audio module": "new AudioContext().audioWorklet.addModule(T).catch(()=>{})",
  "page preparation": `const rules=document.createElement("script");rules.type="speculationrules";
    rules.textContent=JSON.stringify({prerender:[{urls:[T],eagerness:"immediate"}]});document.head.append(rules)`,
  "preparation header": 'location.href="/page/prepare"',
  "identity provider":
    'navigator.credentials.get({identity:{providers:[{configURL:location.origin+T,clientId:"1"}]}}).catch(()=>{})',
};

for (const secure of [false, true]) {
  test(
    secure ? "secure page requests" : "page sockets",
    { timeout: 90000 },
    async (t) => {
      const directory = await mkdtemp(join(tmpdir(), "lux-page-requests-"));
      const store = new Store(directory);
      const runner = new Runner(store);
      const cert = browserCertificate();
      const original = getCACertificates();
      if (secure) setDefaultCACertificates([cert.cert]);
      let path = "";
      const hits: string[] = [];
      const serve: RequestListener = (req, res) => {
        const url = req.url!;
        hits.push(url);
        req.resume();
        if (url === "/page/hop")
          return res.writeHead(302, { location: path }).end();
        if (url === "/page/prepare")
          res.setHeader("speculation-rules", '"/page/rules"');
        if (url === "/page/rules")
          return res
            .writeHead(200, {
              "content-type": "application/speculationrules+json",
            })
            .end(
              JSON.stringify({
                prefetch: [{ urls: [path], eagerness: "immediate" }],
              }),
            );
        if (url.startsWith("/script/")) {
          const scripts: Record<string, string> = {
            socket: 'new WebSocket(location.origin.replace("http","ws")+T)',
            nested: "new Worker(T)",
            read: "fetch(T)",
            write: 'fetch(T,{method:"POST",body:"saved"})',
            events: "new EventSource(T)",
            import: "importScripts(T)",
          };
          return res
            .writeHead(200, { "content-type": "text/javascript" })
            .end(`const T=${JSON.stringify(path)};${scripts[url.slice(8)]}`);
        }
        res.writeHead(200, {
          "content-type": "text/html",
          "cache-control": "no-store",
        });
        res.end("<!doctype html><body>Ready");
      };
      const site = secure ? https(cert, serve) : http(serve);
      site.on("upgrade", (req, socket) => {
        hits.push(req.url!);
        socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
      });
      site.listen(0, "127.0.0.1");
      await once(site, "listening");
      t.after(async () => {
        await runner.executor.close();
        site.closeAllConnections();
        site.close();
        setDefaultCACertificates(original);
        await rm(directory, { recursive: true, force: true });
      });
      const origin = `http${secure ? "s" : ""}://127.0.0.1:${(site.address() as AddressInfo).port}`;
      const project = store.insert(
        "project",
        projectSchema.parse({ origin, allowLocal: true }),
      );
      for (const [name, script] of Object.entries(secure ? actions : sockets)) {
        await t.test(name, async () => {
          for (const allowed of [true, false]) {
            hits.length = 0;
            path = allowed ? "/listed/data" : "/other/data";
            const agent = store.insert(
              "agent",
              agentSchema.parse({
                mode: "first",
                projectId: project.id,
                name: "Page requests",
                task: "Open the page.",
                strictBrowserScope: true,
                rules: [
                  "/page/*",
                  "/script/*",
                  "/listed/*",
                  "/.well-known/*",
                ].map((path) => ({ path, methods: ["GET", "POST"] })),
              }),
            );
            const run = await runner.startRun(agent.id);
            store.update("run", run.id, { state: "running" });
            run.state = "running";
            try {
              const { page, identity } = await runner.executor.page(
                run,
                "browser",
              );
              await page.goto(origin + "/page/start");
              await page.evaluate(
                `{const T=${JSON.stringify(path)},W=location.origin.replace("http","ws")+T;${script}};0`,
              );
              if (name.startsWith("final ")) await page.close();
              const recorded = () =>
                identity.blocked.some((message) => message.includes(path));
              const until = Date.now() + 3500;
              while (!hits.includes(path) && !recorded() && Date.now() < until)
                await new Promise((resolve) => setTimeout(resolve, 30));
              assert.equal(
                hits.includes(path),
                allowed,
                `${name} ${path} at site`,
              );
              assert.equal(recorded(), !allowed, `${name} ${path} in activity`);
            } finally {
              await runner.executor.closeRun(run.id);
              store.update("run", run.id, { state: "stopped" });
            }
          }
        });
      }
    },
  );
}
