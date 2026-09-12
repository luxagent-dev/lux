import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { Agent, fetch as undiciFetch } from "undici";
import { ensure } from "./domain.ts";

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
  // Public IPv6 unicast only; also exclude transition ranges embedding IPv4.
  return (
    isIP(ip) === 6 &&
    /^[23]/.test(ip) &&
    !ip.startsWith("2001:") &&
    !ip.startsWith("2002:")
  );
}
export interface HttpResult {
  status: number;
  headers: Record<string, string>;
  bytes: Buffer;
  cookies: string[];
}
export async function safeRequest(
  url: string,
  options: {
    method?: string;
    body?: string | Buffer;
    headers?: Record<string, string>;
    allowLocal: boolean;
    signal?: AbortSignal;
  },
): Promise<HttpResult> {
  const u = new URL(url);
  ensure(
    ["http:", "https:"].includes(u.protocol) && !u.username && !u.password,
    "Unsupported request URL.",
  );
  const hostname = u.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(hostname)
    ? [{ address: hostname, family: isIP(hostname) }]
    : await lookup(hostname, { all: true });
  ensure(
    addresses.length &&
      (options.allowLocal ||
        addresses.every((a) => isPublicAddress(a.address))),
    "Private network addresses require explicit project access.",
  );
  const selected = addresses[0]!;
  // Pin the checked address for this connection. A second DNS lookup cannot change the destination.
  const dispatcher = new Agent({
    connect: {
      lookup: (_host, _options, callback) => {
        if (_options.all)
          callback(null, [
            { address: selected.address, family: selected.family },
          ]);
        else callback(null, selected.address, selected.family);
      },
    },
  });
  try {
    const response = await undiciFetch(url, {
      method: options.method || "GET",
      body: options.body,
      headers: options.headers,
      redirect: "manual",
      dispatcher,
      signal: AbortSignal.any([
        AbortSignal.timeout(15000),
        ...(options.signal ? [options.signal] : []),
      ]),
    });
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (response.body)
      for await (const chunk of response.body) {
        size += chunk.length;
        ensure(size <= 2_000_000, "Response exceeds the 2 MB limit.");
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
  } finally {
    await dispatcher.close();
  }
}
