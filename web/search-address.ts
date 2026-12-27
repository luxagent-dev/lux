// The search page's address holds what was typed, the chosen type and the
// filters, so a reload, Back and a copied link open the same results.
import {
  findingDateInputSchema,
  type FindingDates,
} from "../src/finding-dates.ts";
import type { RunOutcome } from "../src/agent-status.ts";
import { findingQueueQueryBaseSchema } from "../src/finding-query.ts";

export const searchTypes = [
  "all",
  "finding",
  "agent",
  "run",
  "project",
] as const;
export type SearchType = (typeof searchTypes)[number];

// A run's status, in the words of the Runs list.
export const runStatuses = {
  findings: { label: "Found bugs", outcomes: ["findings"] },
  passed: { label: "Passed", outcomes: ["passed"] },
  active: { label: "In progress", outcomes: ["active"] },
  unfinished: { label: "Didn't finish", outcomes: ["failed", "stopped"] },
} satisfies Record<string, { label: string; outcomes: RunOutcome[] }>;
export type RunStatus = keyof typeof runStatuses;

export type SearchFilters = {
  project?: string;
  severity?: string;
  state?: string;
  /** A person's ID, or "unassigned". */
  assignee?: string;
  tag?: string;
  dates?: FindingDates;
  status?: RunStatus;
};
export type Search = {
  query: string;
  type: SearchType;
  filters: SearchFilters;
};

export const SEARCH_LENGTH = 200;

/** The type a filter is only for. A project filters every type. */
const only = (key: string): SearchType | undefined =>
  key === "project" ? undefined : key === "status" ? "run" : "finding";

/** Another type, without the filters it doesn't have. */
export function chooseType(search: Search, type: SearchType): Search {
  return {
    ...search,
    type,
    filters: Object.fromEntries(
      Object.entries(search.filters).filter(
        ([key, value]) =>
          value !== undefined && [undefined, type].includes(only(key)),
      ),
    ),
  };
}

/** One filter set or, with undefined, removed. It brings its own type along. */
export function chooseFilter<K extends keyof SearchFilters>(
  search: Search,
  key: K,
  value: SearchFilters[K],
): Search {
  return chooseType(
    { ...search, filters: { ...search.filters, [key]: value } },
    (value !== undefined && only(key)) || search.type,
  );
}

export function searchHref({ query, type, filters }: Search) {
  const { dates, ...rest } = filters;
  const params = new URLSearchParams({
    ...(query.trim() ? { q: query.trim() } : {}),
    ...(type === "all" ? {} : { type }),
  });
  for (const [key, value] of Object.entries(rest))
    if (value) params.set(key, value);
  if (dates) {
    params.set("created", dates.createdPeriod);
    if (dates.createdFrom) params.set("from", dates.createdFrom);
    if (dates.createdTo) params.set("to", dates.createdTo);
    params.set("timeZone", dates.timeZone);
  }
  return params.size ? `#search?${params}` : "#search";
}

/** What the address says, without the parts that make no sense. */
export function readSearch(hash: string): Search {
  const params = new URLSearchParams(hash.split("?")[1] || "");
  const fields = findingQueueQueryBaseSchema.shape;
  const read = (key: string, field: keyof typeof fields) => {
    const value = params.get(key);
    return value && fields[field].safeParse(value).success ? value : undefined;
  };
  const dates = findingDateInputSchema.safeParse(
    Object.fromEntries(
      [
        ["createdPeriod", params.get("created")],
        ["createdFrom", params.get("from")],
        ["createdTo", params.get("to")],
        ["timeZone", params.get("timeZone")],
      ].filter(([, value]) => value),
    ),
  );
  const status = params.get("status") ?? "";
  const filters: SearchFilters = {
    project: read("project", "projectId"),
    severity: read("severity", "severity"),
    state: read("state", "state"),
    assignee: read("assignee", "assigneeId"),
    tag: read("tag", "tag"),
    dates:
      dates.success && dates.data.createdPeriod !== "all"
        ? dates.data
        : undefined,
    status: Object.hasOwn(runStatuses, status)
      ? (status as RunStatus)
      : undefined,
  };
  const type = searchTypes.find((name) => name === params.get("type")) ?? "all";
  const narrowed = Object.entries(filters).find(
    ([key, value]) => value !== undefined && only(key),
  );
  return chooseType(
    {
      query: (params.get("q") || "").slice(0, SEARCH_LENGTH),
      type,
      filters,
    },
    type === "all" && narrowed ? only(narrowed[0])! : type,
  );
}

/** The filters as the findings search and the findings list read them. */
export function findingFilters({
  project,
  severity,
  state,
  assignee,
  tag,
  dates,
}: SearchFilters): Record<string, string> {
  return {
    ...(project ? { projectId: project } : {}),
    ...(severity ? { severity } : {}),
    ...(state ? { state } : {}),
    ...(assignee
      ? { assigneeId: assignee === "unassigned" ? "" : assignee }
      : {}),
    ...(tag ? { tag } : {}),
    ...(dates
      ? { createdPeriod: dates.createdPeriod, timeZone: dates.timeZone }
      : {}),
    ...(dates?.createdFrom ? { createdFrom: dates.createdFrom } : {}),
    ...(dates?.createdTo ? { createdTo: dates.createdTo } : {}),
  };
}
