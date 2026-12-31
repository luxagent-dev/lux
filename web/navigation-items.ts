import { AgentIcon, BugIcon, HistoryIcon, PullRequestIcon } from "./icons.tsx";

// The workspace sidebar and phone tabs, including the console on the homepage.
export const navigationItems = [
  { path: "findings", label: "Findings", icon: BugIcon },
  { path: "agents", label: "Agents", icon: AgentIcon },
  { path: "reviews", label: "Reviews", icon: PullRequestIcon },
  { path: "runs", label: "Runs", icon: HistoryIcon },
] as const;
