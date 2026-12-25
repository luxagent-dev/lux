// The search page's address holds what was typed and the chosen type, so a
// reload, Back and a copied link open the same results.
export const searchTypes = [
  "all",
  "finding",
  "agent",
  "run",
  "project",
] as const;
export type SearchType = (typeof searchTypes)[number];
export type Search = { query: string; type: SearchType };

export const SEARCH_LENGTH = 200;

export function searchHref({ query, type }: Search) {
  const params = new URLSearchParams({
    ...(query.trim() ? { q: query.trim() } : {}),
    ...(type === "all" ? {} : { type }),
  });
  return params.size ? `#search?${params}` : "#search";
}

export function readSearch(hash: string): Search {
  const params = new URLSearchParams(hash.split("?")[1] || "");
  return {
    query: (params.get("q") || "").slice(0, SEARCH_LENGTH),
    type: searchTypes.find((type) => type === params.get("type")) ?? "all",
  };
}

// The way back from a finding that a search led to.
let last = "#search";
export const lastSearchHref = () => last;
export const rememberSearch = (href: string) => {
  last = href;
};
