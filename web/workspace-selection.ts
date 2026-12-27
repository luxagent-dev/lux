import { replaceAddress } from "./address.ts";
import { forgetLists } from "./finding-view-memory.ts";
import { routeFromLocation } from "./model.ts";

// Where the same page lives in another workspace. Records belong to one
// workspace, so a record page falls back to its list.
function equivalentPage(personal: boolean) {
  const route = routeFromLocation(location);
  if (route.name === "agent") return "#agents";
  if (route.name === "run" || route.name === "logs") return "#runs";
  if (route.name === "check") return "#checks";
  if (route.name === "reviews") return "reviews";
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
  hash = equivalentPage(personal),
) {
  rememberWorkspace(owner, personal);

  forgetLists();
  replaceAddress(`/${hash}`);
  location.reload();
}
