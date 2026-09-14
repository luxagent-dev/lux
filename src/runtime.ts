import { ensure } from "./domain.ts";

// Local infrastructure must never be selected by a deployed control server.
export function localRuntime() {
  const mode = process.env.LUX_RUNTIME || "hosted";
  ensure(["hosted", "local"].includes(mode), "Invalid Lux runtime.", 503);
  ensure(
    mode !== "local" || !process.env.VERCEL,
    "Local runtime is disabled on Vercel.",
    503,
  );
  return mode === "local";
}

export function localControlOrigin(origin: string, worker = false) {
  const url = new URL(origin);
  ensure(
    localRuntime() &&
      url.protocol === "http:" &&
      (worker
        ? url.hostname === "host.containers.internal"
        : ["localhost", "127.0.0.1"].includes(url.hostname)) &&
      !url.username &&
      !url.password &&
      url.pathname === "/" &&
      !url.search &&
      !url.hash &&
      !!url.port,
    "Local control must use a loopback address and an explicit port.",
    503,
  );
  return url.origin;
}

export function localTargetHostname(hostname: string, allowLocal: boolean) {
  if (!allowLocal || !localRuntime()) return hostname;
  const loopback =
    hostname === "localhost" || hostname === "::1" || /^127\./.test(hostname);
  if (process.env.LUX_RUN_ID)
    return loopback ? "host.containers.internal" : hostname;
  return hostname === "host.containers.internal" ? "127.0.0.1" : hostname;
}

export function isControlOrigin(origin: string) {
  if ([process.env.APP_ORIGIN, process.env.LUX_WORKER_ORIGIN].includes(origin))
    return true;
  if (!localRuntime() || !process.env.APP_ORIGIN) return false;
  const url = new URL(origin),
    control = new URL(process.env.APP_ORIGIN);
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  return ["localhost", "::1", "host.containers.internal"].includes(hostname) ||
    /^127\./.test(hostname)
    ? url.protocol === control.protocol && url.port === control.port
    : false;
}
