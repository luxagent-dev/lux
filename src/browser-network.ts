import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { connect } from "node:net";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensure } from "./domain.ts";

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
  const start = () =>
    chromium.launch({
      headless: true,
      chromiumSandbox: process.platform === "linux",
      timeout,
      ...(env ? { env } : {}),
    });
  return start().catch((error: unknown) => {
    if (error instanceof Error && error.name === "TimeoutError") return start();
    throw error;
  });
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

// A local proxy for the requests Chromium sends itself: background loads,
// their redirects, and WebSockets. `check` decides each host and returns the
// address to connect to, or throws to refuse it.
export async function startBrowserProxy(
  check: (
    hostname: string,
    port: number,
  ) => Promise<{ address: string; family: number }>,
): Promise<BrowserProxy> {
  const sockets = new Set<Socket>();
  const track = (socket: Socket) => {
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
  const forward = async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const url = new URL(req.url || "");
      ensure(url.protocol === "http:", "Unsupported proxy request.");
      const { hostname, port } = split("http", url.host);
      const socket = track(
        await openConnection(
          hostname,
          await check(hostname, port),
          port,
          false,
        ),
      );
      const headers = { ...req.headers };
      delete headers["proxy-connection"];
      delete headers["proxy-authorization"];
      const upstream = httpRequest(
        {
          method: req.method,
          path: url.pathname + url.search,
          headers,
          createConnection: () => socket,
        },
        (response) => {
          res.writeHead(response.statusCode || 502, response.headers);
          response.pipe(res);
        },
      );
      upstream.on("error", () => res.destroy());
      req.pipe(upstream);
    } catch {
      res.writeHead(403).end();
    }
  };
  const server = createServer((req, res) => void forward(req, res));
  server.on("connection", track);
  server.on("connect", async (req, client: Socket, head: Buffer) => {
    track(client);
    try {
      const { hostname, port } = split("https", req.url || "");
      const upstream = track(
        await openConnection(
          hostname,
          await check(hostname, port),
          port,
          port !== 80,
        ),
      );
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
      client.once("close", () => upstream.destroy());
      upstream.once("close", () => client.destroy());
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
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
