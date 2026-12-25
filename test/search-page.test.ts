// Failures: an address loses what was typed, its type or a filter, or keeps a
// broken one; a filter stays on a type that doesn't have it; special characters
// break the marks; a match far into a long text is not shown.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  chooseFilter,
  chooseType,
  findingFilters,
  readSearch,
  searchHref,
  type Search,
} from "../web/search-address.ts";
import { matches, matchParts, matchSnippet } from "../web/search-match.ts";
import { isWorkspaceHash, routeFromHash } from "../web/model.ts";

const search = (more: Partial<Search> = {}): Search => ({
  query: "",
  type: "all",
  filters: {},
  ...more,
});
const project = "0b2f7a3e-8a55-4c39-9d0c-2f6f4f1f7a11";

test("a search survives its own address", () => {
  for (const value of [
    search(),
    search({ query: "100% a&b #1 + “é”" }),
    search({ query: "NOR-12", type: "finding" }),
    search({ query: "pay", filters: { project } }),
    search({ type: "run", filters: { project, status: "unfinished" } }),
    search({
      query: "pay",
      type: "finding",
      filters: {
        project,
        severity: "low",
        state: "in_progress",
        assignee: "unassigned",
        tag: "a & b",
        dates: {
          createdPeriod: "custom",
          createdFrom: "2026-02-01",
          timeZone: "Europe/Paris",
        },
      },
    }),
  ])
    assert.deepEqual(readSearch(searchHref(value)), value);
  assert.equal(searchHref(search({ query: "  " })), "#search");
  assert.equal(readSearch("#search?type=people").type, "all");
  assert.equal(readSearch(`#search?q=${"x".repeat(900)}`).query.length, 200);
  assert.deepEqual(routeFromHash("#search?q=pay"), { name: "search" });
  assert(isWorkspaceHash("#search?q=pay"));
});

test("an address with broken filters opens without them", () => {
  for (const part of [
    "project=1",
    "severity=huge",
    "status=toString",
    "created=custom",
    "created=today&from=2026-02-01",
    "created=last7&timeZone=Mars",
  ])
    assert.deepEqual(readSearch(`#search?q=pay&${part}`), {
      ...search({ query: "pay" }),
    });
});

test("a filter brings its type, and a type drops filters it doesn't have", () => {
  const start = search({ query: "pay", filters: { project } });
  const low = chooseFilter(start, "severity", "low");
  assert.equal(low.type, "finding");
  assert.deepEqual(low.filters, { project, severity: "low" });
  const active = chooseFilter(low, "status", "active");
  assert.equal(active.type, "run");
  assert.deepEqual(active.filters, { project, status: "active" });
  assert.deepEqual(chooseType(low, "all"), start);
  assert.deepEqual(chooseFilter(low, "severity", undefined), {
    ...start,
    type: "finding",
  });
  assert.equal(readSearch("#search?q=pay&severity=low").type, "finding");
  assert.equal(readSearch("#search?q=pay&status=active").type, "run");
  assert.deepEqual(findingFilters({ assignee: "unassigned", project }), {
    assigneeId: "",
    projectId: project,
  });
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
