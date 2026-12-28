import { lookup } from "node:dns/promises";
import { createServer as createHttpServer } from "node:http";
import { BlockList, connect, isIPv6, type Socket } from "node:net";
import { NPM_REGISTRY } from "./repository-test-rules.ts";

// While packages install, this proxy is the only way out of the repository's
// network. Private and cloud metadata addresses can't be reached through it.
const PRIVATE = new BlockList();
for (const [address, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 3],
] as const)
  PRIVATE.addSubnet(address, bits, "ipv4");
for (const [address, bits] of [
  ["::", 96],
  ["64:ff9b::", 96],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const)
  PRIVATE.addSubnet(address, bits, "ipv6");

export const isPrivateAddress = (address: string) =>
  PRIVATE.check(address, isIPv6(address) ? "ipv6" : "ipv4");

/** An HTTPS proxy that connects to the npm registry and refuses the rest. */
export function registryProxy(resolve: typeof lookup = lookup) {
  const registry = `${new URL(NPM_REGISTRY).host}:443`;
  const server = createHttpServer((_request, response) =>
    response.writeHead(403).end(),
  );
  server.on("connect", (request, client: Socket, first: Buffer) => {
    client.on("error", () => {});
    const refuse = () => client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    if (request.url !== registry) return refuse();
    void (async () => {
      const outer = process.env.HTTPS_PROXY || process.env.https_proxy;
      let out: Socket;
      if (outer) {
        // The sandbox itself has no other way out.
        const url = new URL(outer);
        out = connect(Number(url.port || 80), url.hostname);
        const login = url.username
          ? `Proxy-Authorization: Basic ${Buffer.from(`${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`).toString("base64")}\r\n`
          : "";
        out.write(
          `CONNECT ${registry} HTTP/1.1\r\nHost: ${registry}\r\n${login}\r\n`,
        );
        out.write(first);
      } else {
        const { address } = await resolve(new URL(NPM_REGISTRY).hostname);
        if (isPrivateAddress(address)) return refuse();
        out = connect(443, address);
        out.once("connect", () => {
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          out.write(first);
        });
      }
      out.on("error", () => client.destroy());
      client.on("close", () => out.destroy());
      out.pipe(client).pipe(out);
    })().catch(refuse);
  });
  return server;
}
