import { dashboardAddress } from "./address";
import { CommandPalette } from "./uiarc/command-palette/command-palette";
import { SettingsIcon } from "./icons";
import { useEffect, useState, type ReactNode } from "react";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { containTabFocus, useInertBackground } from "./ui.tsx";
import { AgentIcon, FolderIcon, SearchIcon as FindIcon } from "./icons.tsx";
import { findingState } from "./finding-list.tsx";
import { FindingStateMark } from "./finding-state-mark.tsx";
import { findingHref } from "./finding-address.ts";
import { openFindingsRoute } from "./finding-view-memory.ts";
import { useTypingDelay } from "./typing-delay.ts";
import {
  navigate,
  type FindingQueue,
  type RequestFn,
  type State,
} from "./model.ts";

type Entry = {
  id: string;
  label: string;
  note?: string;
  keywords?: string[];
  icon?: ReactNode;
  open: () => void;
};
type Group = { name: string; entries: Entry[] };
export type PaletteAction = {
  label: string;
  icon?: ReactNode;
  select: () => void;
};

const SHOWN = 6;

/** Find a finding, an agent, a project or a page, and open it. */
export function Palette({
  state,
  owner,
  request,
  actions,
  close,
}: {
  state: State;
  owner?: string;
  request: RequestFn;
  /** Pages and settings the person's role may open. */
  actions: PaletteAction[];
  close: () => void;
}) {
  const [typed, setTyped] = useState("");
  const [found, setFound] = useState<{ query: string; queue: FindingQueue }>();
  const [failedQuery, setFailed] = useState<string>();

  const [frame, setFrame] = useState<HTMLDivElement | null>(null);

  useInertBackground(frame);
  const query = typed.trim();
  const delay = useTypingDelay(query, 150);
  useEffect(() => {
    let live = true;
    setFailed(undefined);
    const timer = window.setTimeout(() => {
      void request<FindingQueue>("/api/findings/search", "POST", {
        search: query.slice(0, 200),
        page: 1,
        pageSize: SHOWN,
        // Without a word, what waits; with one, every finding that has it.
        ...(query
          ? { snooze: "all", includeClosed: true }
          : { snooze: "active", feedStatus: "needs_review" }),
        ...(owner ? { workspaceOwner: owner } : {}),
      })
        .then((queue) => {
          if (!live) return;
          setFound({ query, queue });
          setFailed(undefined);
        })
        .catch(() => {
          if (live) setFailed(query);
        });
    }, delay());
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [query, request, owner, delay]);
  const has = (text: string) =>
    text.toLowerCase().includes(query.toLowerCase());
  const queue = found?.queue;
  // Until the answer to these words is here, only what already matches them.
  const matches =
    found?.query === query
      ? found.queue.items
      : query
        ? (queue?.items ?? []).filter((item) => has(item.title))
        : [];
  const permitted = (key: string) => state.permissions?.includes(key) ?? true;
  const focusField = (id: string) => {
    navigate("workspace/general");
    const find = () => {
      if (!dashboardAddress().startsWith("#workspace/general")) return false;
      const field = document.getElementById(id);
      if (!field || field.matches(":disabled")) return false;
      field.focus({ preventScroll: true });
      field.scrollIntoView({ block: "center" });
      return true;
    };
    if (find()) return;
    const observer = new MutationObserver(() => {
      if (find()) observer.disconnect();
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["disabled"],
    });
    setTimeout(() => observer.disconnect(), 3000);
  };
  const fields =
    state.hosted && permitted("admin")
      ? [
          ["runs", "Concurrent runs", "parallel agents limit"],
          ["spending", "Monthly spending limit", "budget cost dollars"],
          ["retention", "Keep evidence (days)", "retention delete evidence"],
          ["minutes", "Verification time (minutes)", "timeout checks"],
        ].map(([id, label, terms]) => ({
          id: "general-" + id,
          label: label!,
          note: "General",
          keywords: terms!.split(" "),
          icon: <SettingsIcon />,
          open: () =>
            focusField(
              id === "spending" ? "account-monthly-limit" : "general-" + id,
            ),
        }))
      : [];
  const destinations = [
    ["general", "General", permitted("admin")],
    ["issue-tracking", "Issue tracking", state.hosted && permitted("read")],
    ["issue-access", "MCP access", state.hosted && permitted("credentials")],
    ["members", "Members", !!state.permissions && permitted("read")],
  ] as const;
  const groups: Group[] = [
    {
      name: "Findings",
      entries: [
        ...matches.map((item) => ({
          id: item.id,
          label: item.title,
          icon: (
            <FindingStateMark state={findingState(item, queue!.workflow)} />
          ),
          open: () => {
            window.location.hash = findingHref(item.id);
          },
        })),
        ...(query && queue && found.query === query && queue.total > SHOWN
          ? [
              {
                id: "all-matches",
                label: `Show all ${queue.total} matches`,
                icon: <FindIcon />,
                open: () =>
                  navigate(openFindingsRoute(undefined, query, owner)),
              },
            ]
          : []),
      ],
    },
    {
      name: "Agents",
      entries: state.agents
        .filter((agent) => !agent.archivedAt && query && has(agent.name))
        .slice(0, SHOWN)
        .map((agent) => ({
          id: agent.id,
          label: agent.name,
          icon: <AgentIcon />,
          open: () => navigate(`agent/${agent.id}`),
        })),
    },
    {
      name: "Projects",
      entries: state.projects
        .filter((project) => query && has(project.name))
        .slice(0, SHOWN)
        .map((project) => ({
          id: project.id,
          label: project.name,
          icon: <FolderIcon />,
          open: () => navigate(openFindingsRoute({ id: project.id, owner })),
        })),
    },
    {
      name: "Settings",
      entries: [
        ...destinations
          .filter(([, , show]) => show)
          .map(([section, label]) => ({
            id: "settings-" + section,
            label,
            icon: <SettingsIcon />,
            open: () => navigate("workspace/" + section),
          })),
        ...fields,
      ],
    },
    {
      name: "Go to",
      entries: actions
        .filter(
          ({ label }) =>
            !(
              (label === "Usage and billing" && !permitted("billing")) ||
              (["AI provider keys", "Credentials"].includes(label) &&
                !permitted("credentials"))
            ),
        )
        .map((action) => ({
          id: action.label,
          label: action.label,
          icon: action.icon,
          open: action.select,
        })),
    },
  ].filter((group) => group.entries.length);
  const entries = groups.flatMap((group) =>
    group.entries.map((entry) => ({ ...entry, group: group.name })),
  );
  return (
    <Dialog.Root open onOpenChange={(open) => !open && close()}>
      <Dialog className="palette">
        <div
          ref={setFrame}
          className="palette-frame"
          onKeyDown={containTabFocus}
        >
          <Dialog.Title className="sr-only">Search</Dialog.Title>
          <CommandPalette
            autoFocus
            label="Search"
            pending={found?.query !== query && failedQuery !== query}
            failed={failedQuery === query}
            placeholder="Search Lux"
            onQueryChange={setTyped}
            onClose={close}
            items={entries.map(
              ({ group, label, id, note, icon, keywords }) => ({
                id: encodeURIComponent(group + "-" + id),
                label,
                description: note,
                group,
                icon,
                keywords: group === "Findings" ? query.split(/\s+/) : keywords,
              }),
            )}
            onSelect={({ id }) => {
              const entry = entries.find(
                (item) => encodeURIComponent(item.group + "-" + item.id) === id,
              );
              if (!entry) return;
              close();
              requestAnimationFrame(entry.open);
            }}
          />
          {failedQuery === query && (
            <p role="alert" className="palette-note">
              Findings could not be searched. Try again.
            </p>
          )}
        </div>
      </Dialog>
    </Dialog.Root>
  );
}
