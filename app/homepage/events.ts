import type { EventKind, Tag } from "./content/types.ts";
import type { IconName } from "./icons.tsx";

/** One look for each kind of recorded event: in the console, the cards and the replay. */
export const KINDS: Record<EventKind, { icon: IconName; name: string }> = {
  click: { icon: "click", name: "Click" },
  request: { icon: "request", name: "Request" },
  measure: { icon: "ruler", name: "Measure" },
  thought: { icon: "user", name: "AI tester" },
};
/** The three kinds of finding: a small gray icon each, no color. */
export const TAG_ICON: Record<Tag, IconName> = {
  Bug: "bug",
  UI: "ui",
  UX: "ux",
};
