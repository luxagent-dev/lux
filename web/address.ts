import { clearConnectionResult } from "../src/page-address.ts";
import type { OpenPage } from "../src/open-page.ts";
/**
 * Changes the address without telling Next. Next replaces these functions on
 * `window.history` and writes the address again once its router has updated.
 * By then someone may have chosen another page, and would be taken back.
 *
 * The state is always null: Next ignores such an entry on Back, but reloads the
 * page for any other state it did not write.
 */
const write =
  (name: "pushState" | "replaceState") =>
  (url: string | URL): void => {
    History.prototype[name].call(window.history, null, "", url);
    if (typeof url === "string" && url.startsWith("#"))
      window.dispatchEvent(new Event("lux:address"));
  };

export const pushAddress = write("pushState");
export const replaceAddress = write("replaceState");

const routes = new Map<string, string>();
const queues = new Map<string, string>();
export const openedFindingQueue = () =>
  typeof location !== "undefined" && !location.hash
    ? queues.get(routeKey())
    : undefined;

function routeKey(path: string = location.pathname + location.search) {
  if (!path.includes("?")) return path;
  const url = new URL(path, location.origin);
  url.searchParams.delete("mode");
  url.searchParams.delete("findingInvite");
  clearConnectionResult(url.searchParams);
  return url.pathname + url.search;
}
export function installPage(page: OpenPage & { requested: string }) {
  const here = location.pathname + location.search;
  if (location.pathname === page.requested) {
    routes.set(routeKey(here), page.address);
    routes.set(routeKey(page.path), page.address);
    if (page.address.startsWith("#finding/"))
      queues.set(routeKey(page.path), page.queue ?? page.owner);
    if (!location.hash && here !== page.path) replaceAddress(page.path);
  }
  return clearPagePaths;
}

export function clearPagePaths() {
  routes.clear();
  queues.clear();
}
export function dashboardAddress() {
  const address = location.hash || routes.get(routeKey()) || "";
  return address.replace(/^#feed(?=\?|$)/, "#findings");
}
export const dashboardHash = () =>
  dashboardAddress().startsWith("#") ? dashboardAddress() : "";

// The dashboard still keeps filters, focus and return positions by route.
// A readable path and a legacy fragment describe the same route.
export function showPath(path: string, address: string, queue?: string) {
  const mode = new URLSearchParams(location.search).get("mode");
  if (mode === "light" || mode === "dark") {
    const target = new URL(path, location.origin);
    target.searchParams.set("mode", mode);
    path = target.pathname + target.search;
  }
  routes.set(routeKey(path), address);
  if (queue) queues.set(routeKey(path), queue);
  if (location.pathname + location.search + location.hash !== path)
    History.prototype.replaceState.call(history, null, "", path);
}

export function knownPath() {
  return routes.has(routeKey());
}
