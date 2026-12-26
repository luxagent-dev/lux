import { findingViewLocation } from "../src/finding-view-inputs.ts";
import { FINDINGS_PAGE } from "./finding-list-page.ts";
import type { SavedFindingView } from "./finding-view-memory.ts";
import type { FindingQueue, RequestFn } from "./model.ts";

/** The remembered list with the findings before or after the ones it holds. */
export async function extendFindingView(
  view: SavedFindingView,
  to: "before" | "after",
  request: RequestFn,
): Promise<SavedFindingView> {
  const location = findingViewLocation(view.hash);
  if (!location) return view;
  const read = async (page: number) => {
    const queue = await request<FindingQueue>("/api/findings/search", "POST", {
      ...location.query,
      includeClosed: location.query.snooze === "all",
      ...(location.workspaceOwner
        ? { workspaceOwner: location.workspaceOwner }
        : {}),
      page,
      pageSize: FINDINGS_PAGE,
    });
    return queue.items
      .map((item) => item.id)
      .filter((id) => !view.ids.includes(id));
  };
  if (to === "before") {
    const ids = await read(Math.ceil(view.start / FINDINGS_PAGE));
    return ids.length
      ? {
          ...view,
          ids: [...ids, ...view.ids],
          start: Math.max(0, view.start - ids.length),
        }
      : view;
  }
  // Opening findings marks them read, which can move the unread ones after
  // them onto pages the list has already shown. Look there first.
  const next = Math.floor((view.start + view.ids.length) / FINDINGS_PAGE) + 1;
  for (let page = Math.max(1, next - 1); page <= next; page++) {
    const ids = await read(page);
    if (ids.length) return { ...view, ids: [...view.ids, ...ids] };
  }
  return view;
}
