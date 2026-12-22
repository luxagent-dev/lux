// Failures: control cannot reach the proxy; browser requests bypass it; proxy
// DNS defeats address pinning; TLS loses the original hostname; private targets
// evade access checks; NO_PROXY is ignored; cancellation repeats a request;
// every file of a page opens a new tunnel; files wait for each other in one
// tunnel; a kept tunnel lets a private target through.
import assert from "node:assert/strict";
import { createServer } from "node:https";
import { createServer as createProxy } from "node:http";
import { connect } from "node:net";
import type { Duplex } from "node:stream";
import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Connections, safeRequest } from "../src/network.ts";
import { nativeBrowserRuntime } from "../src/native-browser-runtime.ts";

const sockets = new Set<Duplex>();
const tunnels: string[] = [];
const hosts: string[] = [];
const together: (() => void)[] = [];
let requestHanging!: () => void;
const hangStarted = new Promise<void>((resolve) => {
  requestHanging = resolve;
});
const server = createServer(
  {
    key: readFileSync(process.env.LUX_TLS_KEY!),
    cert: readFileSync(process.env.NODE_EXTRA_CA_CERTS!),
  },
  (request, response) => {
    hosts.push(request.headers.host!);
    assert.equal(request.headers["proxy-authorization"], undefined);
    if (request.url === "/api/worker/native-browser") {
      assert.equal(request.headers.authorization, "Bearer fixture-run-token");
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ value: { ready: true } }));
    } else if (request.url === "/hang") requestHanging();
    else if (request.url === "/together") {
      // Answers only once three requests are open at the same time.
      together.push(() => response.end("together"));
      if (together.length === 3) for (const answer of together) answer();
    } else response.end("verified through proxy");
  },
);
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
const port = (server.address() as { port: number }).port;
const plain = createProxy((request, response) => {
  assert.equal(request.headers.host, "localhost");
  assert.equal(request.headers["proxy-authorization"], undefined);
  response.end("verified HTTP through proxy");
});
await new Promise<void>((done) => plain.listen(0, "127.0.0.1", done));
const plainPort = (plain.address() as { port: number }).port;
const proxy = createProxy();
proxy.on("connect", (request, socket, head) => {
  tunnels.push(request.url!);
  if (!/^(localhost|127\.0\.0\.1|\[::1\]):[0-9]+$/.test(request.url!)) {
    console.error("Invalid fixture CONNECT authority: " + request.url);
    socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    return;
  }
  assert.equal(
    request.headers["proxy-authorization"],
    "Basic " + Buffer.from("fixture:proxy-password").toString("base64"),
  );
  const upstream = connect(
    request.url!.endsWith(":80") ? plainPort : port,
    "127.0.0.1",
    () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    },
  );
  for (const connection of [socket, upstream]) {
    sockets.add(connection);
    connection.on("error", () => {});
    connection.on("close", () => sockets.delete(connection));
  }
  socket.on("close", () => upstream.destroy());
  upstream.on("close", () => socket.destroy());
});
await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
const proxyPort = (proxy.address() as { port: number }).port;
// This port has no server. Only the fixture proxy can route it to the TLS server.
const unused = createProxy();
await new Promise<void>((done) => unused.listen(0, "127.0.0.1", done));
const unusedPort = (unused.address() as { port: number }).port;
await new Promise<void>((done) => unused.close(() => done()));
const origin = "https://localhost:" + unusedPort;
const proxyUrl = "http://fixture:proxy-password@127.0.0.1:" + proxyPort;
Object.assign(process.env, {
  HTTP_PROXY: proxyUrl,
  HTTPS_PROXY: proxyUrl,
  http_proxy: proxyUrl,
  https_proxy: proxyUrl,
  NO_PROXY: "",
  no_proxy: "",
});
try {
  const runtime = nativeBrowserRuntime({
    origin,
    runId: "fixture-run",
    token: "fixture-run-token",
  });
  assert.equal(runtime.tool.type, "mcp");
  if (runtime.tool.type !== "mcp" || runtime.tool.transport.type !== "stdio")
    throw new Error("Expected a stdio browser transport.");
  const transport = runtime.tool.transport;
  const inherited = { ...process.env, ...runtime.environment.env };
  const env = {
    NODE_ENV: "test" as const,
    ...Object.fromEntries(
      (transport.env_vars || []).flatMap((name) =>
        inherited[name] === undefined ? [] : [[name, inherited[name]]],
      ),
    ),
  };
  Object.assign(env, transport.env);
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import {remoteConnection} from './src/remote.ts';
       const result=await remoteConnection(process.env.LUX_BROWSER_ORIGIN,process.env.LUX_BROWSER_RUN_ID,process.env.LUX_BROWSER_TOKEN)('native-browser','bootstrap');
       console.log(JSON.stringify(result));`,
    ],
    { env, timeout: 10000 },
  );
  assert.deepEqual(JSON.parse(stdout), { ready: true });
  const response = await safeRequest(origin, { allowLocal: true });
  assert.equal(response.status, 200);
  assert.equal(response.bytes.toString(), "verified through proxy");
  assert.match(tunnels.at(-1)!, /^(127\.0\.0\.1|\[::1\]):[0-9]+$/);
  assert.equal(hosts.at(-1), "localhost:" + unusedPort);
  const pinnedTunnel = tunnels.at(-1);
  assert.equal(
    (await safeRequest("https://localhost/", { allowLocal: true })).status,
    200,
  );
  assert.match(tunnels.at(-1)!, /^(127\.0\.0\.1|\[::1\]):443$/);
  assert.equal(hosts.at(-1), "localhost");
  assert.equal(
    (
      await safeRequest("http://localhost/", { allowLocal: true })
    ).bytes.toString(),
    "verified HTTP through proxy",
  );
  assert.match(tunnels.at(-1)!, /^(127\.0\.0\.1|\[::1\]):80$/);
  await assert.rejects(
    safeRequest("https://127.0.0.1:" + unusedPort, { allowLocal: true }),
    (error: Error & { cause?: { code?: string } }) =>
      error.cause?.code === "ERR_TLS_CERT_ALTNAME_INVALID",
  );
  const beforePrivate = tunnels.length;
  await assert.rejects(
    safeRequest(origin, { allowLocal: false }),
    /Private network addresses/,
  );
  assert.equal(tunnels.length, beforePrivate);
  const connections = new Connections();
  const read = (path: string, allowLocal = true) =>
    safeRequest(origin + path, { allowLocal, connections, timeoutMs: 5000 });
  for (let n = 0; n < 5; n++) assert.equal((await read("/")).status, 200);
  await Promise.all([read("/together"), read("/together"), read("/together")]);
  const sharedTunnels = tunnels.splice(beforePrivate).length;
  assert(sharedTunnels <= 4, `8 requests opened ${sharedTunnels} tunnels`);
  await assert.rejects(read("/", false), /Private network addresses/);
  await connections.close();
  assert.equal(tunnels.length, beforePrivate);
  process.env.no_proxy = "localhost";
  assert.equal(
    (await safeRequest("https://localhost:" + port, { allowLocal: true }))
      .status,
    200,
  );
  assert.equal(tunnels.length, beforePrivate);
  process.env.no_proxy = "";
  const beforeCancel = tunnels.length;
  const controller = new AbortController();
  const pending = safeRequest(origin + "/hang", {
    allowLocal: true,
    signal: controller.signal,
  });
  const rejected = assert.rejects(pending);
  await Promise.race([
    hangStarted,
    new Promise((_, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Proxy request did not arrive.")),
        5000,
      );
      timer.unref();
    }),
  ]);
  controller.abort();
  await rejected;
  assert.equal(tunnels.length, beforeCancel + 1);
  await mkdir("test-results/network-proxy", { recursive: true });
  await writeFile(
    "test-results/network-proxy/receipt.json",
    JSON.stringify({
      passed: true,
      command: "node --test test/network-tls.test.ts",
      environment:
        "Local TLS server, authenticated CONNECT proxy, temporary CA",
      controlViaProxy: true,
      targetViaProxy: true,
      pinnedTunnel,
      originalHostPreserved: true,
      defaultHttpPort: true,
      defaultHttpsPort: true,
      mismatchedCertificateRejected: true,
      privateTargetRejected: true,
      requestsThroughSharedTunnels: { requests: 8, tunnels: sharedTunnels },
      noProxyRespected: true,
      cancellationSentOnce: true,
    }),
  );
} finally {
  for (const socket of sockets) socket.destroy();
  server.closeAllConnections();
  plain.closeAllConnections();
  await Promise.all([
    new Promise<void>((done) => proxy.close(() => done())),
    new Promise<void>((done) => server.close(() => done())),
    new Promise<void>((done) => plain.close(() => done())),
  ]);
}
