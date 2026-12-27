import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer as http, type RequestListener } from "node:http";
import { createServer as https } from "node:https";
import { connect, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { Runner } from "../src/runner.ts";
import { Store } from "./sqlite-store.ts";

// A page may read from its own site's other addresses unless the agent is
// limited to its rules. Those reads carry no cookies and no sign-in, and an
// answer cannot store cookies.
const host = "203.0.113.5";
const names = [
  "HTTP_PROXY",
  "http_proxy",
  "HTTPS_PROXY",
  "https_proxy",
  "NO_PROXY",
  "no_proxy",
] as const;

for (const secure of [false, true])
  test(
    `page reads from the same host on another ${secure ? "secure " : ""}port`,
    { timeout: 90000 },
    async (t) => {
      const directory = await mkdtemp(join(tmpdir(), "lux-page-reads-"));
      const store = new Store(directory);
      const runner = new Runner(store);
      const scheme = secure ? "https" : "http";
      const origin = `${scheme}://${host}`;
      const api = `${origin}:8443`;
      const password = randomUUID();
      const token = randomUUID();
      const received: {
        at: string;
        cookie?: string;
        authorization?: string;
        referer?: string;
      }[] = [];
      const note = (site: string): RequestListener => {
        return (req) =>
          received.push({
            at: `${site} ${req.method} ${req.url}`,
            cookie: req.headers.cookie,
            authorization: req.headers.authorization,
            referer: req.headers.referer,
          });
      };
      const redirects: Record<string, string> = {
        "/start/api": `${api}/items`,
        "/start/chain": "/start/next",
        "/start/next": `${api}/hop`,
        "/start/own": "/other",
        "/start/password": `${api}/items?detail=${password}`,
      };
      const app: RequestListener = (req, res) => {
        note("app")(req, res);
        const location = redirects[req.url!];
        if (location) return res.writeHead(302, { location }).end();
        if (req.url === "/worker")
          return res
            .writeHead(200, { "content-type": "text/javascript" })
            .end(
              `onconnect=(e)=>fetch("${api}/items",{credentials:"include"}).then(r=>r.text(),()=>"failed").then(t=>e.ports[0].postMessage(t))`,
            );
        res.setHeader("content-type", "text/html");
        res.setHeader(
          "set-cookie",
          req.url === "/" ? "session=fixture; Path=/; HttpOnly" : "own=fixture",
        );
        res.end(
          req.url === "/" ? "<!doctype html><title>Reads</title>" : "own",
        );
      };
      const other: RequestListener = (req, res) => {
        note("api")(req, res);
        res.setHeader("access-control-allow-origin", origin);
        res.setHeader("access-control-allow-credentials", "true");
        res.setHeader("access-control-allow-headers", "authorization,x-page");
        res.setHeader("set-cookie", "api=fixture; Path=/");
        if (req.url === "/hop")
          return res.writeHead(307, { location: "/items" }).end();
        res.end("items");
      };
      const original = getCACertificates();
      let certificate = { key: "", cert: "" };
      if (secure) {
        const [key, cert] = [join(directory, "key"), join(directory, "cert")];
        execFileSync(
          "openssl",
          [
            ..."req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost -addext".split(
              " ",
            ),
            `subjectAltName=IP:${host}`,
            "-keyout",
            key,
            "-out",
            cert,
          ],
          { stdio: "ignore" },
        );
        certificate = {
          key: await readFile(key, "utf8"),
          cert: await readFile(cert, "utf8"),
        };
        setDefaultCACertificates([certificate.cert]);
      }
      const [site, second] = [app, other].map((listener) =>
        secure ? https(certificate, listener) : http(listener),
      ) as [ReturnType<typeof http>, ReturnType<typeof http>];
      for (const server of [site, second])
        server.on("upgrade", (req, socket) => {
          note("socket")(req, undefined as never);
          socket.destroy();
        });
      const proxy = http();
      const tunnels = new Set<Socket>();
      proxy.on("connect", (req, client: Socket, head: Buffer) => {
        const target = req.url!.endsWith(":8443") ? second : site;
        const upstream = connect((target.address() as AddressInfo).port);
        for (const socket of [client, upstream]) {
          tunnels.add(socket);
          socket.on("error", () => socket.destroy());
        }
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        upstream.write(head);
        upstream.pipe(client).pipe(upstream);
      });
      for (const server of [site, second, proxy]) {
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
      }
      const environment = names.map((name) => process.env[name]);
      for (const name of names)
        process.env[name] = name.toLowerCase().startsWith("http")
          ? `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`
          : "";
      t.after(async () => {
        await runner.executor.close();
        names.forEach((name, index) => {
          if (environment[index] === undefined) delete process.env[name];
          else process.env[name] = environment[index];
        });
        setDefaultCACertificates(original);
        for (const socket of tunnels) socket.destroy();
        for (const server of [site, second, proxy]) {
          server.closeAllConnections();
          server.close();
        }
        await rm(directory, { recursive: true, force: true });
      });
      const project = store.insert("project", projectSchema.parse({ origin }));
      runner.executor.useRunAccess(project.id, {
        login: { username: randomUUID(), password },
      });
      const read = (url: string, options = "") =>
        `fetch("${url}",{credentials:"include",${options}}).then(async r=>r.status+" "+await r.text(),()=>"failed")`;
      const prepare = (kind: string) =>
        `{const rules=document.createElement("script");rules.type="speculationrules";
        rules.textContent=JSON.stringify({${kind}:[{urls:["/prepared"],eagerness:"immediate"}]});
        document.head.append(rules)};new Promise(r=>setTimeout(()=>r("asked"),700))`;
      // Script, what the page gets, and the last request that arrives.
      const reads: Record<string, [string, string, string]> = {
        direct: [read(`${api}/items`), "200 items", "api GET /items"],
        "with headers": [
          read(
            `${api}/items`,
            `headers:{authorization:"${token}","x-page":"1"}`,
          ),
          "200 items",
          "api GET /items",
        ],
        "after a redirect": [read("/start/api"), "200 items", "api GET /items"],
        "after several redirects": [
          read("/start/chain"),
          "200 items",
          "api GET /items",
        ],
        "keepalive after a redirect": [
          read("/start/api", "keepalive:true"),
          "200 items",
          "api GET /items",
        ],
        "headers only": [
          read("/start/api", 'method:"HEAD"'),
          "200 ",
          "api HEAD /items",
        ],
        "own path after a redirect": [
          read("/start/own"),
          "200 own",
          "app GET /other",
        ],
        "shared worker": [
          `new Promise(r=>{const w=new SharedWorker("/worker");w.port.onmessage=e=>r(e.data)})`,
          "items",
          "api GET /items",
        ],
      };
      const refused: Record<string, string> = {
        write: read(`${api}/items`, 'method:"POST",body:"saved"'),
        "own write": read("/other", 'method:"POST",body:"saved"'),
        password: read(`${api}/items?detail=${password}`),
        "password after a redirect": read("/start/password"),
        socket: `new Promise(r=>{const w=new WebSocket("${api.replace("http", "ws")}/items");w.onopen=()=>r("open");w.onclose=()=>r("failed")})`,
        "page preparation": prepare("prerender"),
        "page prefetch": prepare("prefetch"),
        "page download": `{const a=document.createElement("a");a.href="/file";a.download="file";
          document.body.append(a);a.click()};new Promise(r=>setTimeout(()=>r("asked"),700))`,
      };
      for (const strictBrowserScope of [false, true]) {
        const agent = store.insert(
          "agent",
          agentSchema.parse({
            mode: "first",
            projectId: project.id,
            name: strictBrowserScope ? "Rules only" : "Page reads",
            task: "Load the page.",
            strictBrowserScope,
            rules: ["/", "/start/*", "/worker"].map((path) => ({
              path,
              methods: ["GET", "HEAD"],
            })),
          }),
        );
        const run = await runner.startRun(agent.id);
        store.update("run", run.id, { state: "running" });
        run.state = "running";
        const { page } = await runner.executor.page(run, "browser");
        await page.goto(`${origin}/`);
        if (secure) {
          assert.equal(
            await page.evaluate(
              `fetch("/start/api").catch(()=>{}).then(()=>fetch("/worker")).then(r=>r.text()).then(()=>performance.getEntriesByType("resource").at(-1).nextHopProtocol)`,
            ),
            "h2",
          );
        }
        for (const [name, [script, answer, last]] of Object.entries(reads))
          await t.test(
            `${name}${strictBrowserScope ? ", rules only" : ""}`,
            async () => {
              received.length = 0;
              const value = await page.evaluate(script);
              const outside = received.filter(
                ({ at }) => at.startsWith("api") || at.includes("/other"),
              );
              if (strictBrowserScope) {
                assert.equal(value, "failed");
                return assert.deepEqual(outside, []);
              }
              assert.equal(value, answer);
              assert.equal(outside.at(-1)?.at, last);
              for (const { cookie, authorization, referer } of outside) {
                assert.equal(cookie, undefined);
                assert.equal(authorization, undefined);
                assert(!referer || referer === `${origin}/`, referer);
              }
            },
          );
        for (const [name, script] of Object.entries(refused))
          await t.test(
            `${name} stays blocked${strictBrowserScope ? ", rules only" : ""}`,
            async () => {
              received.length = 0;
              const value = await page.evaluate(script);
              assert.equal(value, name.startsWith("page") ? "asked" : "failed");
              assert.deepEqual(
                received.filter(({ at }) => !at.startsWith("app GET /start/")),
                [],
              );
            },
          );
        assert.deepEqual(
          (await page.context().cookies()).map(({ name }) => name),
          ["session"],
        );
        await runner.executor.closeRun(run.id);
        // Every saved status came from a site.
        const statuses = store
          .forRun("evidence", run.id)
          .map(({ observation }) => observation.status)
          .filter((status) => status !== undefined);
        assert(statuses.length);
        assert(
          statuses.every((status) => [200, 302, 307].includes(Number(status))),
          JSON.stringify(statuses),
        );
      }
    },
  );
