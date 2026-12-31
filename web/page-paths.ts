import {
  dashboardAddress,
  hasPageHash,
  knownPath,
  showPath,
} from "./address.ts";
import {
  findingFilters,
  pagePath,
  type PageKind,
} from "../src/page-address.ts";
import { reviewLocation } from "../src/review-route.ts";
import type { recordAddress } from "../app/record-address.ts";
import type { FindingWorkspace } from "./model.ts";
import type { WorkspaceList } from "./workspace-switcher.tsx";

// One click fires popstate and hashchange, and the workspace list can arrive
// while the first page is looked up. Each asks for the same address.
const lookups = new Map<string, ReturnType<typeof recordAddress>>();
function lookUp(
  resolve: typeof recordAddress,
  ...item: Parameters<typeof recordAddress>
) {
  const key = JSON.stringify(item);
  let lookup = lookups.get(key);
  if (!lookup) {
    lookup = resolve(...item).finally(() => lookups.delete(key));
    lookups.set(key, lookup);
  }
  return lookup;
}

export function followPagePaths(
  list: WorkspaceList | { current: string; slug: string },
  resolve: typeof recordAddress,
  request: <T>(url: string) => Promise<T>,
) {
  const current =
    "slug" in list
      ? { owner: list.current, slug: list.slug }
      : list.workspaces.find((item) => item.owner === list.current);
  if (!current?.slug) return;
  const slug = current.slug;
  let version = 0;
  const update = async () => {
    const requestVersion = ++version;
    const opened = location.href;
    if (!hasPageHash() && knownPath()) return;
    // Sign-in, billing and invitation callbacks consume their own query.
    if (
      location.pathname === "/" &&
      location.search &&
      !/^\?mode=(dark|light)$/.test(location.search)
    )
      return;
    const address = dashboardAddress() || location.pathname;
    if (reviewLocation(address)) {
      showPath(pagePath(slug, address), address);
      return;
    }
    if (!address.startsWith("#")) return;
    const [name, search] = address.slice(1).split("?");
    const resource = name === "workspace" ? "workspace/general" : name;
    const [route, id] = resource!.split("/");
    const query = new URLSearchParams(search);
    // Earlier filtered links without a status opened all findings.
    if (
      (route === "findings" || route === "feed") &&
      search &&
      !query.has("snooze") &&
      !query.has("feedStatus")
    )
      query.set("snooze", "all");
    const project = route === "findings" && query.get("projectId");
    const record = project ? "project" : route === "logs" ? "run" : route;
    const key = project || id;
    const preferred = query.get("workspaceOwner") || list.current;
    if ("slug" in list && preferred !== list.current) return;
    if (
      record &&
      key &&
      ["project", "finding", "agent", "run", "check"].includes(record)
    ) {
      const result = await lookUp(
        resolve,
        record as PageKind,
        key,
        preferred,
        route === "logs",
        route === "logs" ? query.get("finding") || undefined : undefined,
      );
      if (!result || requestVersion !== version || location.href !== opened)
        return;
      let path = result.path;
      if (project) {
        path = path.split("?")[0] + findingFilters(query, true);
      } else if (route === "logs" && query.has("record")) {
        const log = new URL(path, location.origin);
        log.searchParams.set("record", query.get("record")!);
        path = log.pathname + log.search;
      }
      if (result.owner !== list.current) {
        location.replace(path);
        return;
      }
      showPath(
        path,
        address,
        route === "finding" ? (result.queue ?? result.owner) : undefined,
      );
      return;
    }
    if (
      !/^(?:findings|feed|home|agents|runs|checks|usage|reviews|workspace\/(?:general|automatic-fixes|code-checks|review-merge|verification|triggers|fix-preferences|notifications|profile|issue-tracking|issue-access|connections|agent-access|api-tokens|provider-keys|credentials|activity|usage|members|security|policies|audit|connectors|data|service-accounts)|new-workspace(?:\/invite)?)$/.test(
        resource!,
      )
    )
      return;
    const target =
      "slug" in list
        ? current
        : list.workspaces.find((item) => item.owner === preferred);
    if (!target) {
      if (resource !== "findings" && resource !== "feed") return;
      const queues = await request<FindingWorkspace[]>(
        "/api/findings/workspaces",
      );
      if (requestVersion !== version || location.href !== opened) return;
      const queue = queues.find((item) => item.owner === preferred);
      if (queue?.slug)
        showPath(pagePath(queue.slug, "findings", query), address);
      return;
    }
    const path = pagePath(
      target.slug,
      route === "feed" ? "findings" : resource!,
      query,
    );
    if (target.owner !== list.current) {
      location.replace(path);
      return;
    }
    showPath(path, address);
  };
  const sync = () => {
    void update().catch(() => {
      /* The original link remains usable offline. */
    });
  };
  const back = (event: PopStateEvent) => {
    // Reloading Runs clears the in-memory routes. Back to this workspace's
    // list needs no record lookup and must keep the current document alive.
    if (
      !hasPageHash() &&
      !knownPath() &&
      location.pathname === "/" + slug + "/findings"
    ) {
      const query = new URLSearchParams(location.search);
      query.delete("mode");
      query.set("workspaceOwner", list.current);
      if (!query.has("snooze") && !query.has("feedStatus")) {
        query.set("snooze", "active");
        query.set("feedStatus", "needs_review");
      }
      showPath(
        location.pathname + location.search + location.hash,
        "#findings?" + query,
      );
    }
    if (!hasPageHash() && location.pathname === "/" && !location.search) {
      // A click on the loading frame can leave the first entry at the root.
      showPath(pagePath(slug, "findings"), "#findings");
    }
    if (!hasPageHash() && knownPath()) {
      window.dispatchEvent(
        new HashChangeEvent("hashchange", { newURL: location.href }),
      );
    } else if (
      event.isTrusted &&
      !hasPageHash() &&
      location.pathname !== "/" &&
      location.pathname !== "/search" &&
      location.pathname !== "/" + slug + "/search" &&
      !reviewLocation(location.pathname) &&
      document.querySelector(".lux-workspace")
    ) {
      location.reload();
    } else sync();
  };
  window.addEventListener("popstate", back);
  window.addEventListener("hashchange", sync);
  window.addEventListener("lux:address", sync);
  sync();
  return () => {
    version++;
    window.removeEventListener("popstate", back);
    window.removeEventListener("hashchange", sync);
    window.removeEventListener("lux:address", sync);
  };
}
