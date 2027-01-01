import type { ColorScheme } from "../../web/theme-script.ts";
// The gallery, isolated previews, screenshots, and agent manifest share this
// inventory. Add a screen here once; changes to its real UI need no copies.
export const devices = {
  desktop: { width: 1440, height: 960 },
  phone: { width: 390, height: 844 },
} as const;
export type Device = keyof typeof devices;
export type Mode = ColorScheme;
export type SampleState = "populated" | "empty" | "loading" | "error";
export type Screen = {
  id: string;
  title: string;
  group: string;
  route: string;
  states: readonly SampleState[];
  /** Shows this component's example instead of the dashboard. */
  component?: "dialog";
  steps?: readonly { selector: string; text?: string; media?: string }[];
  ready: string;
};
const lists = ["populated", "empty", "loading", "error"] as const;
const settings = (id: string, title: string, ready: string): Screen => ({
  id,
  title,
  group: "Settings",
  route: "workspace/" + id,
  states: ["populated"],
  ready,
});
export const screens: readonly Screen[] = [
  {
    id: "agents",
    title: "Agents",
    group: "Workspace",
    route: "agents",
    states: lists,
    ready: "main h1",
  },
  {
    id: "runs",
    title: "Runs",
    group: "Workspace",
    route: "runs",
    states: lists,
    ready: "main h1",
  },
  {
    id: "findings",
    title: "Findings",
    group: "Workspace",
    route: "findings",
    states: lists,
    ready: '[aria-label="Findings"]',
  },
  {
    id: "reviews",
    title: "Reviews",
    group: "Workspace",
    route: "reviews",
    states: ["populated", "empty"],
    ready: "[data-review-ready]",
  },
  {
    id: "connect-github",
    title: "Connect GitHub",
    group: "Workspace",
    route: "reviews",
    states: ["populated"],
    ready: ".connect-access",
  },
  {
    id: "usage",
    title: "Usage and billing",
    group: "Workspace",
    route: "usage",
    states: ["populated"],
    ready: ".usage-page",
  },
  {
    id: "agent",
    title: "Agent details",
    group: "Details",
    route: "agent/{agent}",
    states: ["populated"],
    ready: ".agent-detail-view",
  },
  {
    id: "run",
    title: "Run results",
    group: "Details",
    route: "run/{run}",
    states: ["populated"],
    ready: ".run-metadata",
  },
  {
    id: "finding",
    title: "Finding details",
    group: "Details",
    route: "finding/{finding}",
    states: ["populated"],
    ready: ".finding-queue-detail",
  },
  {
    id: "new-investigation",
    title: "New investigation",
    group: "Forms",
    route: "agents",
    states: ["populated"],
    steps: [{ selector: "#new-agent" }],
    ready: "#repository-form",
  },
  {
    id: "edit-agent",
    title: "Edit agent",
    group: "Forms",
    route: "agent/{agent}",
    states: ["populated"],
    steps: [{ selector: "button", text: "Edit agent settings" }],
    ready: "#editor-form",
  },
  {
    id: "fix-settings",
    title: "Automatic fixes",
    group: "Settings",
    route: "agent/{agent}",
    states: ["populated"],
    steps: [{ selector: ".agent-fix-summary" }],
    ready: "#fix-settings-form",
  },
  {
    id: "workspace",
    title: "Workspace settings",
    group: "Settings",
    route: "workspace/general",
    states: ["populated"],
    ready: "#workspace-dialog #general-form",
  },
  settings("connections", "Connections", "#connections-dialog"),
  settings("agent-access", "Agent access", "#agent-connections"),
  settings("api-tokens", "Lux API tokens", "#token-editor"),
  settings("provider-keys", "AI provider keys", "#openai-editor"),
  settings("credentials", "Credentials", "#editor-form"),
  {
    id: "add-running-app",
    title: "Add a running app",
    group: "Settings",
    route: "workspace/general",
    states: ["populated"],
    steps: [
      {
        media: "(max-width: 899px)",
        selector:
          ".workspace-settings-more, .mobile-menu-shell button:last-child",
      },
      {
        selector:
          ".settings-sidebar .workspace-settings-nav button, .workspace-settings-more button, .mobile-menu-row",
        text: "Add a running app",
      },
    ],
    ready: "#editor-form",
  },
  {
    id: "dialog",
    title: "Dialog",
    group: "Forms",
    route: "agents",
    states: ["populated"],
    component: "dialog",
    ready: "#rename-dialog",
  },
];
export const findScreen = (id: string | null | undefined) =>
  screens.find((screen) => screen.id === id);
export function previewUrl(
  id: string,
  mode: Mode,
  state: SampleState = "populated",
) {
  return `/design/preview?${new URLSearchParams({ screen: id, mode, state })}`;
}
export function thumbnailUrl(
  id: string,
  device: Device,
  mode: Mode,
  revision = "",
) {
  return `/design-thumbnails/${encodeURIComponent(revision)}/${id}-${device}-${mode}.png`;
}
export function readSelection(search: string) {
  const query = new URLSearchParams(search);
  const screen = findScreen(query.get("screen"));
  const state = query.get("state") as SampleState;
  return {
    screen,
    missing: query.has("screen") && !screen,
    state: screen?.states.includes(state)
      ? state
      : ("populated" as SampleState),
    device:
      query.get("device") === "phone"
        ? ("phone" as const)
        : ("desktop" as const),
    mode: query.get("mode") === "dark" ? ("dark" as const) : ("light" as const),
    group: query.get("group") || "All screens",
    search: query.get("q") || "",
  };
}
