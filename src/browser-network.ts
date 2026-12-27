import { execFileSync } from "node:child_process";
import { browserCertificate } from "./browser-certificate.ts";
import type { Browser } from "playwright";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { Agent, createServer, request as httpRequest } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { connect, isIP } from "node:net";
import { connect as secureConnect, checkServerIdentity } from "node:tls";
import { constants, createSecureServer, Http2ServerResponse } from "node:http2";
import { once } from "node:events";
import { Duplex } from "node:stream";
import { callbackify } from "node:util";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensure } from "./domain.ts";

const certificates = new WeakMap<
  Browser,
  ReturnType<typeof browserCertificate>
>();

// Whether the installed Playwright has Lux's patch, which sends every redirect
// hop through context.route.
export function browserRoutesRedirects() {
  try {
    const require = createRequire(
      // The bundled browser server is CommonJS, where import.meta.url is empty.
      typeof __filename === "string" ? __filename : import.meta.url,
    );
    const fromPlaywright = createRequire(
      require.resolve("playwright/package.json"),
    );
    const manifest: { luxRoutesChromiumRedirects?: boolean } = JSON.parse(
      readFileSync(
        fromPlaywright.resolve("playwright-core/package.json"),
        "utf8",
      ),
    );
    return manifest.luxRoutesChromiumRedirects === true;
  } catch {
    return false;
  }
}

// Chromium normally starts within seconds. One that hangs seldom hangs again, so
// stop it early and try once more.
export async function startBrowser({
  env,
  timeout = 30_000,
}: { env?: Record<string, string | undefined>; timeout?: number } = {}) {
  const { chromium } = await import("playwright");
  const certificate = browserCertificate();
  const start = () =>
    chromium.launch({
      headless: true,
      // Keep background redirects on the same route as ordinary fetches.
      args: [
        "--disable-features=KeepAliveInBrowserMigration",
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
        `--ignore-certificate-errors-spki-list=${certificate.hash}`,
      ],
      chromiumSandbox: process.platform === "linux",
      timeout,
      ...(env ? { env } : {}),
    });
  const browser = await start().catch((error: unknown) => {
    if (error instanceof Error && error.name === "TimeoutError") return start();
    throw error;
  });
  certificates.set(browser, certificate);
  browser.once("disconnected", () => certificates.delete(browser));
  return browser;
}

// Chromium on Linux trusts only its own NSS store. The hosted sandbox gives
// Node its egress proxy's certificate authority through NODE_EXTRA_CA_CERTS,
// so Chromium gets a home directory whose store trusts the same authority.
let trustHome: string | undefined;
export function browserTrustHome(file = process.env.NODE_EXTRA_CA_CERTS) {
  if (process.platform !== "linux" || !file) return undefined;
  if (trustHome) return trustHome;
  const certificates =
    readFileSync(file, "utf8").match(
      /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g,
    ) || [];
  ensure(
    certificates.length,
    "The sandbox certificate file has no certificates.",
  );
  const home = mkdtempSync(join(tmpdir(), "lux-browser-home-"));
  const store = join(home, ".pki", "nssdb");
  mkdirSync(store, { recursive: true });
  const certutil = (args: string[]) => {
    try {
      execFileSync("certutil", ["-d", "sql:" + store, ...args], {
        stdio: "pipe",
      });
    } catch (error) {
      throw new Error(
        (error as NodeJS.ErrnoException).code === "ENOENT"
          ? "Chromium needs certutil (libnss3-tools) to trust the sandbox's certificate authority."
          : `Chromium could not trust the sandbox's certificate authority: ${String((error as { stderr?: Buffer }).stderr || error).trim()}`,
      );
    }
  };
  certutil(["-N", "--empty-password"]);
  certificates.forEach((certificate, index) => {
    const path = join(home, `authority-${index}.pem`);
    writeFileSync(path, certificate);
    certutil(["-A", "-t", "C,,", "-n", `lux-sandbox-${index}`, "-i", path]);
  });
  return (trustHome = home);
}

function upstreamProxy(hostname: string, secure: boolean) {
  const value = secure
    ? process.env.HTTPS_PROXY || process.env.https_proxy
    : process.env.HTTP_PROXY || process.env.http_proxy;
  if (!value) return undefined;
  const bypass = (process.env.NO_PROXY || process.env.no_proxy || "")
    .split(",")
    .map((entry) =>
      entry
        .trim()
        .toLowerCase()
        .replace(/^\*?\./, ""),
    )
    .filter(Boolean);
  const host = hostname.toLowerCase();
  if (
    bypass.some(
      (entry) => entry === "*" || host === entry || host.endsWith("." + entry),
    )
  )
    return undefined;
  const proxy = new URL(value);
  ensure(
    proxy.protocol === "http:",
    "The browser proxy supports only an http upstream proxy.",
  );
  return proxy;
}

// A connection to the checked address. Through an upstream proxy, CONNECT
// names the checked address so the proxy cannot resolve the host again.
async function openConnection(
  hostname: string,
  address: { address: string; family: number },
  port: number,
  secure: boolean,
) {
  const proxy = upstreamProxy(hostname, secure);
  const target = `${address.family === 6 ? `[${address.address}]` : address.address}:${port}`;
  const socket = await new Promise<Socket>((resolve, reject) => {
    const s = proxy
      ? connect(Number(proxy.port) || 80, proxy.hostname)
      : connect(port, address.address);
    s.once("connect", () => resolve(s));
    s.once("error", reject);
  });
  if (!proxy) return socket;
  const authorization = proxy.username
    ? `Proxy-Authorization: Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64")}\r\n`
    : "";
  socket.write(
    `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${authorization}\r\n`,
  );
  await new Promise<void>((resolve, reject) => {
    let header = Buffer.alloc(0);
    const read = (chunk: Buffer) => {
      header = Buffer.concat([header, chunk]);
      const end = header.indexOf("\r\n\r\n");
      if (end === -1) {
        if (header.length > 16384) reject(new Error("Proxy reply too long."));
        return;
      }
      socket.off("data", read);
      if (!/^HTTP\/1\.[01] 200/.test(header.toString("latin1")))
        return reject(new Error("The upstream proxy refused the connection."));
      const rest = header.subarray(end + 4);
      if (rest.length) socket.unshift(rest);
      resolve();
    };
    socket.on("data", read);
    socket.once("error", reject);
  });
  return socket;
}

export type BrowserProxy = { server: string; close: () => Promise<void> };

type ProxyRequest = {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body: (
    budget?: { bytes: number; buffered?: number },
    deadline?: number,
  ) => Promise<Buffer>;
};

type Destination = {
  preflight?: boolean;
  address: string;
  family: number;
  dependency?: boolean;
  beforeSend?: () => Promise<void>;
  transfer?: (bytes: number) => boolean;
};

function browserGone(res: ServerResponse) {
  return (
    res.destroyed ||
    (res instanceof Http2ServerResponse &&
      (res.stream.closed || res.stream.destroyed))
  );
}

function resetResponse(res: ServerResponse) {
  if (browserGone(res) || res.writableEnded) return;
  if (res instanceof Http2ServerResponse) {
    const stream = res.stream;
    if (!stream.closed && !stream.destroyed)
      stream.close(constants.NGHTTP2_INTERNAL_ERROR);
  } else res.destroy();
}

function connectionReason(error: unknown) {
  const code = (error as NodeJS.ErrnoException)?.code || "";
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ISSUER/.test(code))
    return "Certificate verification failed";
  return "Connection refused";
}

// A local proxy for the requests Chromium sends itself: background loads,
// their redirects, and WebSockets. `check` decides each host and returns the
// address to connect to, or throws to refuse it.
export async function startBrowserProxy(
  policy: (
    hostname: string,
    port: number,
    request?: ProxyRequest,
  ) => Promise<Destination>,
  browser?: Browser,
  onReport?: (message: string, kind: "blocked" | "failed") => Promise<void>,
): Promise<BrowserProxy> {
  const certificate = browser && certificates.get(browser);
  const report = (message: string, kind: "blocked" | "failed" = "blocked") =>
    void onReport?.(message, kind).catch(() => {});
  let closed = false;
  const checking = new Set<Promise<Destination>>();
  const check = async (...args: Parameters<typeof policy>) => {
    ensure(!closed, "Connection refused");
    const pending = policy(...args);
    checking.add(pending);
    try {
      const destination = await pending;
      ensure(!closed, "Connection refused");
      return destination;
    } finally {
      checking.delete(pending);
    }
  };
  const sockets = new Set<Socket>();
  const track = (socket: Socket) => {
    if (closed) {
      socket.destroy();
      throw new Error("Connection refused");
    }
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    return socket;
  };
  // A URL leaves out its scheme's own port, so the scheme decides the default.
  const split = (scheme: "http" | "https", authority: string) => {
    const url = new URL(`${scheme}://${authority}`);
    return {
      hostname: url.hostname.replace(/^\[|\]$/g, ""),
      port: Number(url.port) || (scheme === "http" ? 80 : 443),
    };
  };
  const open = async (url: URL, destination: Destination) => {
    ensure(!closed, "Connection refused");
    const secure = url.protocol === "https:";
    const { hostname, port } = split(secure ? "https" : "http", url.host);
    const socket = track(
      await openConnection(hostname, destination, port, secure),
    );
    if (!secure) return socket;
    const tls = secureConnect({
      socket,
      servername: isIP(hostname) ? undefined : hostname,
      rejectUnauthorized: true,
      checkServerIdentity: (_, peer) => checkServerIdentity(hostname, peer),
    });
    track(tls);
    tls.setTimeout(30000, () =>
      tls.destroy(new Error("Connection timed out.")),
    );
    await once(tls, "secureConnect");
    tls.setTimeout(0);
    return tls;
  };
  // Each proxy belongs to one browser identity. Key its reads by the result
  // of this request's address check as well as the original site.
  type ReadOptions = { checked: { url: URL; destination: Destination } };
  const reads = Object.assign(
    new Agent({
      keepAlive: true,
      maxSockets: 6,
      maxFreeSockets: 6,
      timeout: 5000,
    }),
    {
      getName({ checked: { url, destination } }: ReadOptions) {
        return `${url.origin}|${destination.family}|${destination.address}`;
      },
      createConnection: callbackify(({ checked }: ReadOptions) =>
        open(checked.url, checked.destination),
      ),
    },
  );
  // Node counts sockets only after asynchronous CONNECT and TLS setup.
  // Reserve a place before starting either, including for a burst over HTTP/2.
  const groups = new Map<string, { active: number; waiting: (() => void)[] }>();
  const reserve = async (origin: string) => {
    const group = groups.get(origin) ?? { active: 0, waiting: [] };
    groups.set(origin, group);
    if (group.active < reads.maxSockets) group.active++;
    else await new Promise<void>((resume) => group.waiting.push(resume));
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      const next = group.waiting.shift();
      if (next) next();
      else if (!--group.active) groups.delete(origin);
    };
  };
  const forward = async (
    req: IncomingMessage,
    res: ServerResponse,
    origin?: string,
    retry = false,
  ): Promise<void> => {
    let checking = false;
    let release = () => {};
    let free = () => {};
    let target = origin || "";
    let reported = false;
    let accepted = false;
    const fail = (reason: string) => {
      if (!reported && !browserGone(res) && !closed) {
        reported = true;
        report(
          `${target}: ${reason}`,
          accepted && ["GET", "HEAD", "OPTIONS"].includes(req.method || "GET")
            ? "failed"
            : "blocked",
        );
      }
      resetResponse(res);
    };
    res.on("error", () => resetResponse(res));
    try {
      const url = new URL(origin ? origin + req.url : req.url || "");
      ensure(
        origin
          ? url.origin === origin && req.url?.startsWith("/")
          : url.protocol === "http:",
        "Unsupported proxy request.",
      );
      const { hostname, port } = split(origin ? "https" : "http", url.host);
      const method = req.method || "GET";
      target = `${method} ${url.origin}${url.pathname}`;
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(req.headers))
        if (!name.startsWith(":") && typeof value === "string")
          headers[name] = value;
      headers.host = url.host;
      delete headers["proxy-connection"];
      delete headers["proxy-authorization"];
      let bytes: Buffer | undefined = retry ? Buffer.alloc(0) : undefined;
      const body: ProxyRequest["body"] = async (budget, deadline) => {
        if (bytes) return bytes;
        const chunks: Buffer[] = [];
        let size = 0;
        const timer =
          deadline === undefined
            ? undefined
            : setTimeout(
                () => {
                  resetResponse(res);
                  req.destroy();
                },
                Math.max(0, deadline - Date.now()),
              );
        if (budget)
          release = () => {
            const left = (budget.buffered ?? 0) - size;
            if (left) budget.buffered = left;
            else delete budget.buffered;
            release = () => {};
          };
        try {
          for await (const chunk of req.iterator({ destroyOnReturn: false })) {
            size += chunk.length;
            if (budget) {
              budget.bytes += chunk.length;
              budget.buffered = (budget.buffered ?? 0) + chunk.length;
              ensure(
                budget.bytes <= 1_000_000_000 &&
                  (budget.buffered ?? 0) <= 80_000_000,
                "Browser transfer limit reached.",
              );
            }
            ensure(size <= 20_000_000, "Browser transfer limit reached.");
            chunks.push(chunk);
          }
        } catch (error) {
          resetResponse(res);
          throw error;
        } finally {
          clearTimeout(timer);
          ensure(
            deadline === undefined || Date.now() < deadline,
            "Time limit reached.",
          );
        }
        return (bytes = Buffer.concat(chunks));
      };
      checking = true;
      const destination = await check(hostname, port, {
        url,
        method,
        headers,
        body,
      });
      accepted = true;
      if (destination.preflight) {
        bytes = Buffer.alloc(0);
        delete headers["content-length"];
        delete headers["transfer-encoding"];
      }
      checking = false;
      if (closed || browserGone(res)) return;
      const reusable =
        (method === "GET" || method === "HEAD") &&
        !retry &&
        (bytes
          ? !bytes.length
          : req.httpVersionMajor === 1 &&
            !req.headers["transfer-encoding"] &&
            !Number(req.headers["content-length"])) &&
        !destination.beforeSend;
      if (reusable) free = await reserve(url.origin);
      const socket = reusable ? undefined : await open(url, destination);
      if (destination.beforeSend && !closed && !browserGone(res)) {
        try {
          checking = true;
          await destination.beforeSend();
          checking = false;
        } catch (error) {
          socket?.destroy();
          throw error;
        }
      }
      if (closed || browserGone(res)) {
        socket?.destroy();
        free();
        return;
      }
      let received = false;
      let detachTimer: NodeJS.Timeout | undefined;
      const detach = () => {
        clearTimeout(detachTimer);
        if (!reusable) return;
        upstream.shouldKeepAlive = false;
        upstream.socket?.emit("agentRemove");
        free();
      };
      const upstream = httpRequest(
        {
          method,
          path: url.pathname + url.search,
          headers,
          ...(socket
            ? { createConnection: () => socket }
            : { agent: reads, checked: { url, destination } }),
        },
        (response) => {
          received = true;
          if (response.headers["content-type"]?.startsWith("text/event-stream"))
            detach();
          if (destination.dependency) {
            delete response.headers["set-cookie"];
            delete response.headers["set-cookie2"];
          }
          if (req.httpVersionMajor === 2) {
            for (const name of [
              "connection",
              "keep-alive",
              "proxy-connection",
              "transfer-encoding",
              "upgrade",
              "te",
              "http2-settings",
            ])
              delete response.headers[name];
          }
          try {
            res.writeHead(response.statusCode || 502, response.headers);
          } catch {
            fail(`Invalid response (HTTP ${response.statusCode})`);
            response.destroy();
            return;
          }
          response.on("data", (chunk: Buffer) => {
            if (destination.transfer?.(chunk.length) === false) {
              resetResponse(res);
              response.destroy();
            }
          });
          response.on("aborted", () => fail("Incomplete response"));
          response.on("error", () => fail("Incomplete response"));
          response.pipe(res);
        },
      );
      if (reusable)
        upstream.once("socket", (connection: Socket) => {
          const mark = () => {
            received = true;
          };
          connection.once("data", mark);
          detachTimer = setTimeout(detach, 1000);
          upstream.once("close", () => {
            clearTimeout(detachTimer);
            connection.off("data", mark);
          });
        });
      upstream.once("close", free);
      upstream.once("error", (error) => {
        if (
          reusable &&
          upstream.reusedSocket &&
          !received &&
          !closed &&
          !browserGone(res)
        ) {
          free();
          void forward(req, res, origin, true);
        } else fail(connectionReason(error));
      });
      upstream.on("upgrade", (_response, socket) => {
        fail("Invalid response (HTTP 101)");
        socket.destroy();
      });
      res.once("close", () => {
        if (!res.writableEnded) upstream.destroy();
      });
      upstream.once("finish", () => release());
      upstream.once("close", () => release());
      if (bytes) upstream.end(bytes);
      else req.pipe(upstream);
    } catch (error) {
      free();
      if (!checking) return fail(connectionReason(error));
      if (!browserGone(res)) {
        if (checking && !res.headersSent) {
          try {
            res.writeHead(403).end();
          } catch {
            resetResponse(res);
          }
        } else resetResponse(res);
      }
    } finally {
      if (closed || browserGone(res) || res.writableEnded) release();
    }
  };
  const server = createServer((req, res) => void forward(req, res));
  const upgrade = async (
    origin: string,
    req: IncomingMessage,
    client: Socket,
    head: Buffer,
  ) => {
    let checking = false;
    let target = origin;
    let accepted = false;
    try {
      ensure(
        req.method === "GET" &&
          req.headers.upgrade?.toLowerCase() === "websocket" &&
          req.url?.startsWith("/") &&
          !req.headers["transfer-encoding"] &&
          !req.headers["content-length"],
        "Connection refused",
      );
      const url = new URL(origin + req.url);
      target = `WebSocket ${url.origin}${url.pathname}`;
      ensure(url.origin === origin, "Connection refused");
      const { hostname, port } = split(
        url.protocol === "https:" ? "https" : "http",
        url.host,
      );
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(req.headers))
        if (typeof value === "string" && !name.startsWith("proxy-"))
          headers[name] = value;
      headers.host = url.host;
      checking = true;
      const destination = await check(hostname, port, {
        url,
        method: "GET",
        headers,
        body: async () => Buffer.alloc(0),
      });
      checking = false;
      accepted = true;
      if (closed || client.destroyed) return;
      const socket = await open(url, destination);
      if (closed || client.destroyed) {
        socket.destroy();
        return;
      }
      const handshake = httpRequest({
        headers,
        method: "GET",
        path: url.pathname + url.search,
        createConnection: () => socket,
      });
      client.once("close", () => socket.destroy());
      socket.once("close", () => client.destroy());
      handshake.on("error", () => client.destroy());
      handshake.on("response", (response) => {
        response.destroy();
        client.destroy();
      });
      handshake.on("upgrade", (response, upstream, rest) => {
        if (
          response.statusCode !== 101 ||
          response.headers.upgrade?.toLowerCase() !== "websocket"
        ) {
          upstream.destroy();
          return;
        }
        const lines = ["HTTP/1.1 101 Switching Protocols"];
        for (let i = 0; i < response.rawHeaders.length; i += 2) {
          const name = response.rawHeaders[i]!;
          if (destination.dependency && /^set-cookie2?$/i.test(name)) continue;
          lines.push(`${name}: ${response.rawHeaders[i + 1]}`);
        }
        client.write(lines.join("\r\n") + "\r\n\r\n", "latin1");
        const charge = (chunk: Buffer) => {
          if (destination.transfer?.(chunk.length) === false) client.destroy();
        };
        if (head.length) {
          charge(head);
          upstream.write(head);
        }
        if (rest.length) {
          charge(rest);
          client.write(rest);
        }
        upstream.on("data", charge).pipe(client);
        client.on("data", charge).pipe(upstream);
      });
      handshake.end();
    } catch (error) {
      if (!checking)
        report(
          `${target}: ${connectionReason(error)}`,
          accepted ? "failed" : "blocked",
        );
      client.destroy();
    }
  };
  server.on("connection", (socket) =>
    closed ? socket.destroy() : track(socket),
  );
  server.on("connect", async (req, client: Socket, head: Buffer) => {
    try {
      const { hostname, port } = split("https", req.url || "");
      await check(hostname, port);
      ensure(certificate, "Connection refused");
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      const origin = new URL(`https://${req.url}`).origin;
      const accept = (first: Buffer) => {
        client.pause();
        client.unshift(first);
        if (first[0] === 71) {
          const plain = createServer((_request, response) => {
            report(`${hostname}:${port}: Connection refused`);
            response.writeHead(403, { connection: "close" }).end();
          });
          plain.on(
            "upgrade",
            (request, socket, rest) =>
              void upgrade(
                new URL(`http://${req.url}`).origin,
                request,
                socket as Socket,
                rest,
              ),
          );
          plain.emit("connection", client);
          client.resume();
          return;
        }
        if (first[0] !== 22) {
          report(`${hostname}:${port}: Connection refused`);
          client.destroy();
          return;
        }
        const local = createSecureServer({
          cert: certificate.cert,
          key: certificate.key,
          allowHTTP1: true,
        });
        local.on("request", (request, response) => {
          void forward(
            request as unknown as IncomingMessage,
            response as unknown as ServerResponse,
            origin,
          );
        });
        local.on("sessionError", () => client.destroy());
        local.on(
          "upgrade",
          (request: IncomingMessage, socket: Socket, rest: Buffer) =>
            void upgrade(origin, request, socket, rest),
        );
        local.on("tlsClientError", () => client.destroy());
        // The first TLS record is already in the readable buffer. Keep it in
        // the stream when TLS takes over the connection.
        local.emit(
          "connection",
          Duplex.from({ readable: client, writable: client }),
        );
        client.resume();
      };
      if (head.length) accept(head);
      else client.once("data", accept);
    } catch {
      client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  // Only an open browser uses the proxy; it must not keep Node running alone.
  server.unref();
  return {
    server: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    close: async () => {
      closed = true;
      reads.destroy();
      const closing = new Promise<void>((resolve) =>
        server.close(() => resolve()),
      );
      for (const socket of sockets) socket.destroy();
      if (checking.size) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([
          Promise.allSettled(checking),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 500);
          }),
        ]);
        clearTimeout(timer);
      }
      await closing;
    },
  };
}
