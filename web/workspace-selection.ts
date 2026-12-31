import { pagePath } from "../src/page-address.ts";
import { knownPath, replaceAddress } from "./address.ts";
import { forgetLists } from "./finding-view-memory.ts";
import { routeFromLocation } from "./model.ts";

// Where the same page lives in another workspace. Records belong to one
// workspace, so a record page falls back to its list.
function equivalentPage(personal: boolean) {
  const route = routeFromLocation(location);
  if (route.name === "agent") return "agents";
  if (route.name === "run" || route.name === "logs") return "runs";
  if (route.name === "check") return "checks";
  if (route.name === "finding") return "findings";
  if (route.name === "workspace")
    return personal &&
      !["issue-tracking", "issue-access"].includes(route.section)
      ? "workspace/general"
      : `workspace/${route.section}`;
  if (route.name === "new-workspace") return "findings";
  return route.name;
}

function workspaceDestination(personal: boolean, slug?: string) {
  const page = equivalentPage(personal);
  if (slug && knownPath()) return pagePath(slug, page);
  // The standalone dashboard serves only the root, search and reviews.
  return page === "reviews" ? "/reviews" : "/#" + page;
}

export function rememberWorkspace(owner: string, personal: boolean) {
  document.cookie = `lux_workspace=${personal ? "" : owner}; Path=/; SameSite=Lax; ${location.protocol === "https:" ? "Secure; " : ""}${personal ? "Max-Age=0" : "Max-Age=2592000"}`;
}

export function selectWorkspace(
  owner: string,
  personal: boolean,
  target?: { slug: string } | `#${string}`,
) {
  rememberWorkspace(owner, personal);

  forgetLists();
  replaceAddress(
    typeof target === "string"
      ? "/" + target
      : workspaceDestination(personal, target?.slug),
  );
  location.reload();
}
