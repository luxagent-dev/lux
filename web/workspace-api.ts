// A dashboard can be open beside another workspace in a second tab.
// The cookie only selects the default when neither page names a workspace.
let owner: string | undefined;
let slug: string | undefined;
export function bindWorkspace(selected: string | undefined, name?: string) {
  slug = name;
  owner = selected;
  return () => {
    owner = undefined;
    slug = undefined;
  };
}
export const searchPath = () => (slug ? "/" + slug + "/search" : "/search");
export const openWorkspace = () => owner;

export function workspaceApi(path: string) {
  if (!owner || !path.startsWith("/api/")) return path;
  const url = new URL(path, "https://lux.invalid");
  url.searchParams.set("workspace", owner);
  return url.pathname + url.search + url.hash;
}
