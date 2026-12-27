import type { SearchType } from "./search-address.ts";

export type Kind = Exclude<SearchType, "all">;
export const KINDS = ["finding", "agent", "run", "project"] as const;
export const NAMES: Record<Kind, string> = {
  finding: "Findings",
  agent: "Agents",
  run: "Runs",
  project: "Projects",
};
export const TYPES = [
  ["all", "All"],
  ...KINDS.map((kind) => [kind, NAMES[kind]] as const),
] as const;
