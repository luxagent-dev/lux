// Failures: an address loses what was typed or its type; special characters
// break the marks; a match far into a long text is not shown; one person's
// searches show for someone else or in another workspace, or outlive a log out.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  clearSearches,
  forgetSearches,
  recentSearches,
  saveSearch,
} from "../web/recent-searches.ts";
import { readSearch, searchHref } from "../web/search-address.ts";
import { matches, matchParts, matchSnippet } from "../web/search-match.ts";
import { isWorkspaceHash, routeFromHash } from "../web/model.ts";

test("a search survives its own address", () => {
  for (const search of [
    { query: "", type: "all" },
    { query: "100% a&b #1 + “é”", type: "all" },
    { query: "NOR-12", type: "finding" },
  ] as const)
    assert.deepEqual(readSearch(searchHref(search)), search);
  assert.equal(searchHref({ query: "  ", type: "all" }), "#search");
  assert.equal(readSearch("#search?type=people").type, "all");
  assert.equal(readSearch(`#search?q=${"x".repeat(900)}`).query.length, 200);
  assert.deepEqual(routeFromHash("#search?q=pay"), { name: "search" });
  assert(isWorkspaceHash("#search?q=pay"));
});

test("matches are found literally and in any case", () => {
  assert.deepEqual(matchParts("Pay (now)", "(NOW"), ["Pay ", "(now", ")"]);
  assert.deepEqual(matchParts("Pay", ""), ["Pay"]);
  assert.equal(matches("a.b", "a?b"), false);
  assert.equal(matches(undefined, "a"), false);
  const long = `${"before ".repeat(30)}the needle ${"after ".repeat(30)}`;
  const snippet = matchSnippet(long, "needle")!;
  assert(snippet.startsWith("…") && snippet.endsWith("…"));
  assert(snippet.includes("the needle after") && snippet.length < 120);
  assert.equal(matchSnippet(long, "absent"), undefined);
});

test("recent searches belong to one person in one workspace", () => {
  const values: Record<string, string> = { "lux-sidebar-open": "false" };
  // Methods stay out of Object.keys, as they do on real storage.
  Object.defineProperties(values, {
    getItem: { value: (key: string) => values[key] ?? null },
    setItem: { value: (key: string, value: string) => (values[key] = value) },
    removeItem: { value: (key: string) => delete values[key] },
  });
  const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    value: values,
    configurable: true,
    writable: true,
  });
  try {
    saveSearch("ann one", "pay");
    saveSearch("ann one", "cart");
    saveSearch("ann one", "PAY");
    saveSearch("ann two", "refund");
    assert.deepEqual(recentSearches("ann one"), ["PAY", "cart"]);
    assert.deepEqual(recentSearches("bob one"), []);
    clearSearches("ann one");
    assert.deepEqual(recentSearches("ann one"), []);
    assert.deepEqual(recentSearches("ann two"), ["refund"]);
    for (let at = 0; at < 20; at++) saveSearch("ann one", `word ${at}`);
    assert.equal(recentSearches("ann one").length, 8);
    forgetSearches();
    assert.deepEqual(Object.keys(values), ["lux-sidebar-open"]);
    values["lux-searches:ann one"] = "{broken";
    assert.deepEqual(recentSearches("ann one"), []);
  } finally {
    if (before) Object.defineProperty(globalThis, "localStorage", before);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});
