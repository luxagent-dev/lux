import { executionSignal } from "./execution-scope.ts";
import { localTargetHostname } from "./runtime.ts";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import {
  EnvHttpProxyAgent,
  Pool,
  buildConnector,
  fetch as undiciFetch,
} from "undici";
import { checkServerIdentity } from "node:tls";
import { ensure } from "./domain.ts";

const specialIPv6 = new BlockList();
for (const [address, prefix] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const)
  specialIPv6.addSubnet(address, prefix, "ipv6");

export function isPublicAddress(address: string): boolean {
  const ip = address.toLowerCase().replace(/^::ffff:/, "");
  if (isIP(ip) === 4) {
    const [a = 0, b = 0] = ip.split(".").map(Number);
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && [0, 168].includes(b)) ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 198 && [18, 19].includes(b))
    );
  }
  // Public unicast, excluding special-use and transition prefixes (IANA IPv6 registry).
  return isIP(ip) === 6 && /^[23]/.test(ip) && !specialIPv6.check(ip, "ipv6");
}
// The address to connect to for a hostname. Every address it resolves to must
// be public unless the caller allows local addresses.
export async function checkedAddress(hostname: string, allowLocal: boolean) {
  const host = localTargetHostname(hostname, allowLocal);
  const addresses = isIP(host)
    ? [{ address: host, family: isIP(host) }]
    : await lookup(host, { all: true });
  ensure(
    addresses.length &&
      (allowLocal || addresses.every((a) => isPublicAddress(a.address))),
    "Private network addresses require explicit project access.",
  );
  return addresses[0]!;
}
export interface HttpResult {
  status: number;
  headers: Record<string, string>;
  bytes: Buffer;
  cookies: string[];
}
interface RequestOptions {
  method?: string;
  body?: string | Buffer;
  headers?: Record<string, string>;
  allowLocal: boolean;
  signal?: AbortSignal;
  maxBytes?: number;
  timeoutMs?: number;
  // Keeps connections open for the next read, until its owner closes them.
  connections?: Connections;
}
type Send = (dispatcher: EnvHttpProxyAgent) => Promise<HttpResult>;

// Open connections by site. Each one stays on the address that was checked when
// it opened, so a later DNS answer cannot move it to a private address.
export class Connections {
  private kept = new Map<string, Promise<EnvHttpProxyAgent>>();
  async read(
    site: string,
    open: () => Promise<EnvHttpProxyAgent>,
    send: Send,
    retry = true,
  ): Promise<HttpResult> {
    const known = this.kept.get(site);
    const connection = known ?? open();
    if (!known) this.kept.set(site, connection);
    try {
      return await send(await connection);
    } catch (error) {
      if (this.kept.get(site) === connection) {
        this.kept.delete(site);
        void connection
          .then((dispatcher) => dispatcher.close())
          .catch(() => {});
      }
      // The site may have closed a kept connection before this request arrived.
      if (!known || !retry || !noResponse(error)) throw error;
      return this.read(site, open, send, false);
    }
  }
  async close() {
    const kept = [...this.kept.values()];
    this.kept.clear();
    await Promise.allSettled(
      kept.map(async (connection) => (await connection).destroy()),
    );
  }
}
// Fetch reports a connection that failed before any response this way. Time
// limits, cancellation and a response that breaks off are different errors.
const noResponse = (error: unknown) =>
  error instanceof TypeError && error.message === "fetch failed";

export async function safeRequest(
  url: string,
  options: RequestOptions,
): Promise<HttpResult> {
  const signal = options.signal || executionSignal();
  signal?.throwIfAborted();
  const u = new URL(url);
  ensure(
    ["http:", "https:"].includes(u.protocol) && !u.username && !u.password,
    "Unsupported request URL.",
  );
  const open = () =>
    openConnection(u.hostname.replace(/^\[|\]$/g, ""), options.allowLocal);
  const send: Send = (dispatcher) => exchange(url, options, dispatcher, signal);
  // A write always gets its own connection. If a kept one closes, nobody can
  // tell whether the site received the write.
  if (options.connections && ["GET", "HEAD"].includes(options.method || "GET"))
    return options.connections.read(
      `${u.origin} ${options.allowLocal}`,
      open,
      send,
    );
  const dispatcher = await open();
  try {
    return await send(dispatcher);
  } finally {
    await dispatcher.close();
  }
}
async function openConnection(originalHostname: string, allowLocal: boolean) {
  const selected = await checkedAddress(originalHostname, allowLocal);
  // Pin the checked address even for an IP-literal URL. TLS still verifies the original host.
  const tls = {
    servername: isIP(originalHostname) ? undefined : originalHostname,
    checkServerIdentity: (
      _hostname: string,
      certificate: Parameters<typeof checkServerIdentity>[1],
    ) => checkServerIdentity(originalHostname, certificate),
  };
  return new EnvHttpProxyAgent({
    connect: buildConnector(tls),
    requestTls: tls,
    factory(origin, options) {
      const poolOptions = options as Pool.Options;
      const connector = poolOptions.connect;
      ensure(
        typeof connector === "function",
        "Request connector is unavailable.",
      );
      return new Pool(origin, {
        ...poolOptions,
        connect: (connection, callback) =>
          connector(
            {
              ...connection,
              hostname: selected.address,
              // CONNECT must use the checked IP, while Host and TLS keep the URL host.
              host: `${selected.family === 6 ? "[" + selected.address + "]" : selected.address}${connection.port ? ":" + connection.port : ""}`,
            },
            callback,
          ),
      });
    },
  });
}
async function exchange(
  url: string,
  options: RequestOptions,
  dispatcher: EnvHttpProxyAgent,
  signal: AbortSignal | undefined,
): Promise<HttpResult> {
  const response = await undiciFetch(url, {
    method: options.method || "GET",
    body: options.body,
    headers: options.headers,
    redirect: "manual",
    dispatcher,
    signal: AbortSignal.any([
      AbortSignal.timeout(options.timeoutMs ?? 15000),
      ...(signal ? [signal] : []),
    ]),
  });
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (response.body && options.maxBytes === 0) await response.body.cancel();
  else if (response.body)
    for await (const chunk of response.body) {
      size += chunk.length;
      ensure(
        size <= (options.maxBytes ?? 20_000_000),
        "Response exceeds the transfer limit.",
      );
      chunks.push(chunk);
    }
  const headers = Object.fromEntries(response.headers.entries());
  // Fetch decoded the response. Do not forward its old encoding or length to a browser.
  delete headers["content-encoding"];
  delete headers["content-length"];
  delete headers["transfer-encoding"];
  return {
    status: response.status,
    headers,
    bytes: Buffer.concat(chunks),
    cookies: response.headers.getSetCookie(),
  };
}
