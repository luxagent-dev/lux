import { findingFilters } from "../src/page-query.ts";
import { openWorkspace } from "./workspace-api.ts";
import { dashboardHash, openedFindingQueue } from "./address.ts";
import { pickedIds } from "./picked-repositories.ts";
import { validTimeZone } from "../src/time-zone.ts";
// What the findings list last showed in this tab: its filters (as the list's
// own address), its page and its scroll position. An open finding has its own
// address, so a reload or a return from it reads the list from here. Leaving
// Findings forgets it.
const KEY = "lux-findings-view";
export type SavedFindingView = {
  hash: string;
  /** The list's page in the browser's history and its address, as opened. */
  entry?: string;
  page: number;
  top: number;
  /** The findings in the order the list shows them. */
  ids: string[];
  /** How many findings of the list come before the first of them. */
  start: number;
  /** How many the whole list has. */
  total: number;
  /** The finding last opened or reached with the keyboard. */
  selected?: string;
};

export function savedFindingView(): SavedFindingView | undefined {
  try {
    const saved = JSON.parse(sessionStorage.getItem(KEY) || "null");
    const queue = openedFindingQueue();
    if (
      queue &&
      new URLSearchParams(saved?.hash?.split("?")[1]).get("workspaceOwner") !==
        queue
    )
      return;
    if (
      typeof saved?.hash === "string" &&
      saved.hash.startsWith("#findings?") &&
      Number.isInteger(saved.page) &&
      saved.page > 0 &&
      Number.isFinite(saved.top) &&
      Array.isArray(saved.ids) &&
      Number.isInteger(saved.start) &&
      Number.isInteger(saved.total)
    )
      return saved;
  } catch {
    // Blocked or damaged storage: the list opens with its usual filters.
  }
  return undefined;
}

/** Sent when the list changes under a finding open beside it, or the reverse. */
export const FINDING_VIEW_SAVED = "lux:finding-view";

export function saveFindingView(view: SavedFindingView) {
  try {
    sessionStorage.setItem(KEY, JSON.stringify(view));
  } catch {
    // The list still works; it only forgets its place.
  }
  window.dispatchEvent(new Event(FINDING_VIEW_SAVED));
}

/** Changes part of what is remembered and keeps the rest, such as the scroll. */
export function updateFindingView(changes: Partial<SavedFindingView>) {
  const saved = savedFindingView();
  if (saved) saveFindingView({ ...saved, ...changes });
}

export function forgetFindingView() {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // Nothing was saved.
  }
}

/** Another workspace starts with its own list, not with one shown before. */
export function forgetLists() {
  forgetFindingView();
  try {
    sessionStorage.removeItem(PAGES_KEY);
    sessionStorage.removeItem(LIST_KEY);
    localStorage.removeItem("lux-finding-workspace");
  } catch {
    // Nothing was saved.
  }
}

/** Where a finding leads back to: the list as it is now. */
export const findingListHref = () => savedFindingView()?.hash ?? "#findings";

const browserEntry = () =>
  (window as { navigation?: { currentEntry?: { key: string } | null } })
    .navigation?.currentEntry?.key;

/**
 * Tells one page in the browser's history from another, also after a reload.
 * The open workspace is part of it: switching keeps the browser's entry, and
 * the filters of one workspace never belong to another.
 */
export const historyPage = () => {
  const workspace =
    openWorkspace() ??
    /(?:^|; )lux_workspace=([^;]*)/.exec(document.cookie)?.[1];
  return `${workspace ?? ""} ${browserEntry() ?? `${visit()}${dashboardHash()}`}`;
};

// The address restored after a reload has explicit defaults and can put
// filters in another order. A shared queue must still have its own key.
export function listEntry(
  entry: string,
  hash: string,
  owner = openWorkspace(),
) {
  if (!owner || !/^#(?:feed|findings)(?:\?|$)/.test(hash)) return entry + hash;
  const query = new URLSearchParams(hash.split("?")[1]);
  const workspace = query.get("workspaceOwner");
  if (query.size && !query.has("snooze") && !query.has("feedStatus"))
    query.set("snooze", "all");
  query.delete("mode");
  query.sort();
  return (
    entry +
    "#findings" +
    (workspace && workspace !== owner ? "/" + workspace : "") +
    findingFilters(query)
  );
}

// What the list showed at each page of the browser's history, since the
// address of a page can say less. Without the Navigation API two pages with
// one address can't be told apart, so nothing is kept: a list then shows what
// its address says, and never fewer findings than that.
const PAGES_KEY = "lux-findings-pages";
const PAGES_KEPT = 50;

function listsShown(): [entry: string, hash: string, page?: number][] {
  try {
    const lists = JSON.parse(sessionStorage.getItem(PAGES_KEY) || "[]");
    return Array.isArray(lists) ? lists : [];
  } catch {
    return [];
  }
}

export const listShownAt = (entry: string) =>
  listsShown().find(([at]) => at === entry)?.[1];

export const listPageAt = (entry: string) => {
  const page = listsShown().find(([at]) => at === entry)?.[2];
  return page && Number.isSafeInteger(page) && page > 0 ? page : 1;
};

export function rememberListAt(entry: string, hash: string, page: number) {
  if (
    !entry ||
    !browserEntry() ||
    (listShownAt(entry) === hash && listPageAt(entry) === page)
  )
    return;
  const others = listsShown().filter(([at]) => at !== entry);
  try {
    sessionStorage.setItem(
      PAGES_KEY,
      JSON.stringify([[entry, hash, page], ...others].slice(0, PAGES_KEPT)),
    );
  } catch {
    // The list then shows what its address says.
  }
}

// Browsers without the Navigation API tell pages apart by address. The same
// address opened anew is another page; a reload or a return is not.
let currentVisit: string | undefined;
function visit() {
  if (currentVisit !== undefined) return currentVisit;
  currentVisit = "";
  try {
    const [load] = performance.getEntriesByType("navigation");
    const again = (load as PerformanceNavigationTiming)?.type !== "navigate";
    currentVisit =
      (again && sessionStorage.getItem("lux-visit")) || String(Math.random());
    sessionStorage.setItem("lux-visit", currentVisit);
  } catch {
    // Blocked storage remembers no list either.
  }
  return currentVisit;
}

// The page in the browser's history that a finding was opened from. That page's
// address can't be changed while the finding is open, so a list that changes
// beside the finding leaves its new address here for the way back.
const LIST_KEY = "lux-findings-list";
type ListPage = { page: string; hash?: string };

export function savedListPage(): ListPage | undefined {
  try {
    return JSON.parse(sessionStorage.getItem(LIST_KEY) || "null") ?? undefined;
  } catch {
    return undefined;
  }
}

export function saveListPage(list: ListPage) {
  try {
    sessionStorage.setItem(LIST_KEY, JSON.stringify(list));
  } catch {
    // Back opens the list with the filters it had before.
  }
}

/**
 * A project's open findings, as a link that works before the page has started.
 * The server renders it, so it leaves out the time zone.
 */
export const projectHref = (id: string, owner?: string) =>
  `/#findings?${new URLSearchParams({
    ...(owner ? { workspaceOwner: owner } : {}),
    projectId: id,
    snooze: "active",
    feedStatus: "needs_review",
  })}`;

/**
 * The projects whose findings the address asks for, as pickedIds reads them.
 * The list says so when a damaged link names no real one.
 */
export const projectsInAddress = () => {
  const hash = dashboardHash();
  const query = new URLSearchParams(
    hash.startsWith("#findings?") ? hash.split("?")[1] : "",
  );
  const picked = query.get("projectIds") || query.get("projectId") || "";
  return pickedIds(picked).every((id) => PROJECT_ID.test(id)) ? picked : "";
};
const PROJECT_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * The open findings, those of one project, or every finding with a word in it.
 * Built by hand: src/finding-view-inputs.ts would add its validator to the
 * first load.
 */
export function openFindingsRoute(
  project?: { id: string; owner?: string },
  search?: string,
  owner = project?.owner,
) {
  if (project && !search && projectsInAddress() === project.id) {
    const hash = dashboardHash();
    const query = new URLSearchParams(hash.slice(hash.indexOf("?") + 1));
    if (!query.has("workspaceOwner") || query.get("workspaceOwner") === owner) {
      query.delete("workspaceOwner");
      // With no date filter a valid zone never changes the list.
      const zones = query.getAll("timeZone");
      if (zones.length === 1 && zones[0] && validTimeZone(zones[0]))
        query.delete("timeZone");
      if (
        query.toString() ===
        new URLSearchParams(projectHref(project.id).split("?")[1]).toString()
      )
        return hash.slice(1);
    }
  }
  const query = new URLSearchParams({
    ...(owner ? { workspaceOwner: owner } : {}),
    ...(project ? { projectId: project.id } : {}),
    ...(search ? { search } : {}),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    ...(search
      ? { snooze: "all" }
      : { snooze: "active", feedStatus: "needs_review" }),
  });
  return `findings?${query}`;
}
