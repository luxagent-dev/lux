import { contentPages } from "../app/content-pages.ts";
import { stableRecordPath, type PageRecord } from "./record-path.ts";
import { reviewLocation, reviewPath } from "./review-route.ts";

export type { PageKind, PageRecord } from "./record-path.ts";
export type PageAddress = {
  workspace: string;
  route: string;
  record?: Pick<PageRecord, "kind" | "key">;
  query: URLSearchParams;
};

const number = /^[1-9]\d{0,9}$/;
const code = /^[A-Z]{2,5}-[1-9]\d{0,9}$/i;
const workspaceName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const settings =
  /^settings\/(general|members|security|service-accounts|policies|data|audit|connectors)$/;
// The callback stays in the initial URL until the dashboard consumes it.
// A saved address must still match after that one-time result is gone.
export function clearConnectionResult(query: URLSearchParams) {
  takeConnectionRestart(query);
  if (["cancelled", "failed"].includes(query.get("linear") ?? ""))
    query.delete("linear");
  if (query.get("github") === "connected") {
    query.delete("github");
    query.delete("agentId");
  }
  if (query.get("linear") === "connected") {
    query.delete("linear");
    query.delete("findingId");
  }
  if (
    ["repositories", "cancelled", "failed"].includes(query.get("github") ?? "")
  )
    query.delete("github");
}

export function takeConnectionRestart(query: URLSearchParams) {
  if (query.get("github") === "restart-repositories") {
    query.delete("github");
    return "repositories";
  }
  for (const provider of ["github", "linear"] as const) {
    if (query.get(provider) === "restart") {
      query.delete(provider);
      if (provider === "github") {
        const from = query.get("restartFrom");
        query.delete("restartFrom");
        if (from === "agents") return "investigation";
        if (from === "agent" || from === "finding") return "fixes";
      }
      return provider;
    }
  }
}

const lists = /^(agents|findings|runs|checks|usage|search)$/;

export function pageAddress(
  pathname: string,
  search = "",
): PageAddress | undefined {
  const [, workspace, ...parts] = pathname.split("/");
  if (
    !pathname.startsWith("/") ||
    !workspace ||
    workspace.length < 2 ||
    workspace.length > 40 ||
    !workspaceName.test(workspace)
  )
    return;
  const query = new URLSearchParams(search);
  const page = parts.join("/");
  const result = (route: string, record?: PageAddress["record"]) => ({
    workspace,
    route,
    record,
    query,
  });
  if (workspace === "new-workspace")
    return !page || page === "invite" ? result(pathname.slice(1)) : undefined;
  if (!page || page === "home" || page === "feed") return result("findings");
  if (lists.test(page)) return result(page);
  if (settings.test(page) || page === "settings")
    return result("workspace/" + (parts[1] || "general"));
  const review = reviewLocation(
    "/" + page.replace(/^review\/([^/]+\/[^/]+)\/(\d+)$/, "reviews/$1/pull/$2"),
  );
  if (review) return result(reviewPath(review.repository, review.number));
  const [kind, key, suffix] = parts;
  if (!key || parts.length > 3) return;
  if (
    kind === "finding"
      ? !code.test(key)
      : !number.test(key) || Number(key) > 2147483647
  )
    return;
  if (kind === "run" && suffix === "logs") return result("logs", { kind, key });
  if (
    kind !== "project" &&
    kind !== "finding" &&
    kind !== "agent" &&
    kind !== "run" &&
    kind !== "check"
  )
    return;
  if (
    suffix &&
    (kind === "check" || kind === "run" || !workspaceName.test(suffix))
  )
    return;
  return result(kind, { kind, key: key.toUpperCase() });
}

export function titlePart(title?: string) {
  return (
    title
      ?.normalize("NFKD")
      .replace(/[\u0300-\u036f'’]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .slice(0, 70)
      .replace(/^-|-$/g, "") || ""
  );
}

export function findingFilters(query: URLSearchParams, project = false) {
  const params = new URLSearchParams(query);
  params.delete("workspaceOwner");
  if (project) params.delete("projectId");
  if (params.get("sort") === "default") params.delete("sort");
  if (params.get("createdPeriod") === "all") params.delete("createdPeriod");
  if (!params.has("createdPeriod")) params.delete("timeZone");
  if (
    params.get("snooze") === "active" &&
    params.get("feedStatus") === "needs_review"
  ) {
    params.delete("snooze");
    params.delete("feedStatus");
  }
  return listQuery(params);
}

export function listQuery(params: URLSearchParams) {
  const words = params.get("search");
  params.delete("search");
  return (
    (params.size ? "?" + params : "") +
    (words ? "#?" + new URLSearchParams({ search: words }) : "")
  );
}

export function pagePath(
  slug: string,
  route: string,
  query = new URLSearchParams(),
  record?: Pick<PageRecord, "key" | "kind" | "title">,
) {
  const page = route
    .replace(/^workspace\//, "settings/")
    .replace(/^\/reviews\/([^/]+\/[^/]+)\/pull\//, "review/$1/")
    .replace(/^\//, "");
  if (page === "new-workspace" || page === "new-workspace/invite")
    return "/" + page;
  if (page === "home") return "/" + slug;
  const title = titlePart(record?.title);
  const path = record
    ? stableRecordPath(slug, record) +
      (route === "logs" ? "/logs" : title ? "/" + title : "")
    : "/" + slug + "/" + page;
  const search =
    route === "findings" || route === "project"
      ? findingFilters(query, !!record)
      : query.size
        ? "?" + query
        : "";
  return path + search;
}

// Sign-in services only need the stable portion of an address.
export function withoutPageTitle(path: string) {
  let stable = path.replace(
    /^(\/[a-z0-9-]+\/(?:finding|agent|project)\/[^/?#]+)\/[^/?#]+/,
    "$1",
  );
  const url = new URL(stable, "https://lux.invalid");
  if (url.searchParams.has("redirect_url") && workspaceRewrite(url.pathname)) {
    url.searchParams.delete("redirect_url");
    stable = url.pathname + url.search + url.hash;
  }
  if (
    !/^\/[a-z0-9-]+\/(?:agent|project|finding|run)\/[^/?#]+(?:[?#]|$)/.test(
      stable,
    )
  )
    return stable;
  const project = url.pathname.split("/")[2] === "project";
  const mode = url.searchParams.get("mode");
  const query = project ? url.searchParams : new URLSearchParams();
  query.delete("redirect_url");
  query.delete("mode");
  if (mode === "dark" || mode === "light") query.set("mode", mode);
  return url.pathname + (query.size ? "?" + query : "");
}

// Copy the stable key of the open record. While an old link is resolving,
// keep its working ID without carrying a previous page's title into the link.
export function sharedFindingPath(pathname: string, hash: string, id: string) {
  const page = pageAddress(pathname);
  if (!hash && page?.record?.kind === "finding")
    return pagePath(page.workspace, "finding", undefined, page.record);
  return "/#finding/" + id;
}

export function sharedLogPath(here: URL, legacy: string, record: string) {
  const page = pageAddress(here.pathname, here.search);
  if (here.hash || page?.route !== "logs") return "/" + legacy;
  const query = new URLSearchParams();
  const finding = page.query.get("finding");
  if (finding) query.set("finding", finding);
  query.set("record", record);
  return here.pathname + "?" + query;
}

export function sharedViewPath(here: URL, current: string, link: string) {
  const page = pageAddress(here.pathname);
  const query = new URLSearchParams(link.split("?")[1]);
  const selected = new URLSearchParams(current.split("?")[1]);
  const project = query.get("projectId");
  if (
    (here.hash && !here.hash.startsWith("#?search=")) ||
    !page ||
    page.route !== (project ? "project" : "findings") ||
    project !== selected.get("projectId") ||
    (selected.has("workspaceOwner") &&
      query.get("workspaceOwner") !== selected.get("workspaceOwner"))
  )
    return "/" + link;
  return pagePath(page.workspace, page.route, query, page.record);
}

// Keep Next's fixed pages and its statically generated information pages
// ahead of workspace names. The database reserves these names as well.
export const publicRoots: ReadonlySet<string> = new Set([
  "account",
  "accuracy",
  "admin",
  "alert-emails",
  "api",
  "approve",
  "bugs",
  "dashboard",
  "demo",
  "design",
  "finding-invite",
  "guides",
  "home",
  "homepage",
  "markdown",
  "mcp",
  "oauth",
  "pricing",
  "privacy",
  "reset-password",
  "search",
  "reviews",
  "sign-in",
  "sign-up",
  "signed-out",
  "sso",
  "support",
  "terms",
]);

export function workspaceRewrite(pathname: string) {
  // A new public page takes the bare name only. Existing record links stay valid.
  // /results was one, and still leads to the blog.
  if (
    ["/blog", "/results"].includes(pathname) ||
    Object.hasOwn(contentPages, pathname.slice(1))
  )
    return;
  if (publicRoots.has(pathname.split("/")[1] ?? "")) return;
  if (pageAddress(pathname)) return "/dashboard" + pathname;
}

export function isSearchPath(pathname: string) {
  if (pathname === "/search") return true;
  const parts = pathname.split("/");
  if (parts.length !== 3 || parts[2] !== "search") return false;
  return !!workspaceRewrite(pathname);
}
