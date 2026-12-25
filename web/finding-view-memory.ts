// What the findings list last showed in this tab: its filters (as the list's
// own address), its page and its scroll position. An open finding has its own
// address, so a reload or a return from it reads the list from here. Leaving
// Findings forgets it.
const KEY = "lux-findings-view";
export type SavedFindingView = {
  hash: string;
  page: number;
  top: number;
  /** The list's address in the history, which stays behind while a finding
      is open and the filters beside it change. */
  address?: string;
};

export function savedFindingView(): SavedFindingView | undefined {
  try {
    const saved = JSON.parse(sessionStorage.getItem(KEY) || "null");
    if (
      typeof saved?.hash === "string" &&
      saved.hash.startsWith("#findings?") &&
      Number.isInteger(saved.page) &&
      saved.page > 0 &&
      Number.isFinite(saved.top)
    )
      return saved;
  } catch {
    // Blocked or damaged storage: the list opens with its usual filters.
  }
  return undefined;
}

export function saveFindingView(view: SavedFindingView) {
  try {
    sessionStorage.setItem(KEY, JSON.stringify(view));
  } catch {
    // The list still works; it only forgets its place.
  }
}

export function forgetFindingView() {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // Nothing was saved.
  }
}

/**
 * The open findings, or those of one project, without any other filter. Built
 * by hand: src/finding-view-inputs.ts would add its validator to the first load.
 */
export function openFindingsRoute(project?: { id: string; owner?: string }) {
  const query = new URLSearchParams({
    ...(project?.owner ? { workspaceOwner: project.owner } : {}),
    ...(project ? { projectId: project.id } : {}),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    snooze: "active",
    feedStatus: "needs_review",
  });
  return `findings?${query}`;
}
