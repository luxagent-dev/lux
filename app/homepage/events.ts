import type { EventKind } from "./content/types.ts";
import type { IconName } from "./icons.tsx";

/** One look for each kind of recorded event: in the console and the cards. */
export const KINDS: Record<EventKind, { icon: IconName; name: string }> = {
  read: { icon: "show", name: "Code" },
  test: { icon: "terminal", name: "Test" },
  click: { icon: "click", name: "Click" },
  request: { icon: "request", name: "Request" },
  measure: { icon: "search", name: "Check" },
};
