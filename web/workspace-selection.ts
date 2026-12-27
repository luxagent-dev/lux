import { dashboardHash, replaceAddress } from "./address.ts";
import { forgetLists } from "./finding-view-memory.ts";
import { routeFromHash } from "./model.ts";

// Where the same page lives in another workspace. Records belong to one
// workspace, so a record page falls back to its list.
function equivalentHash(hash: string, personal: boolean) {
  const route = routeFromHash(hash);
  if (route.name === "agent") return "#agents";
  if (route.name === "run") return "#runs";
  if (route.name === "finding") return "#findings";
  if (route.name === "workspace")
    return personal ? "#workspace/general" : `#workspace/${route.section}`;
  if (route.name === "new-workspace") return "#findings";
  return `#${route.name}`;
}

export function rememberWorkspace(owner: string, personal: boolean) {
  document.cookie = `lux_workspace=${personal ? "" : owner}; Path=/; SameSite=Lax; ${location.protocol === "https:" ? "Secure; " : ""}${personal ? "Max-Age=0" : "Max-Age=2592000"}`;
}

export function selectWorkspace(
  owner: string,
  personal = false,
  hash = equivalentHash(dashboardHash(), personal),
) {
  rememberWorkspace(owner, personal);

  forgetLists();
  replaceAddress(`/${hash}`);
  location.reload();
}
