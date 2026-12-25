import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { containTabFocus, useInertBackground } from "./ui.tsx";
import { AgentIcon, FolderIcon, SearchIcon as FindIcon } from "./icons.tsx";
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
  const id = useId();
  const [typed, setTyped] = useState("");
  const [found, setFound] = useState<{ query: string; queue: FindingQueue }>();
  const [failed, setFailed] = useState(false);
  const [at, setAt] = useState(0);
  const [frame, setFrame] = useState<HTMLDivElement | null>(null);
  const list = useRef<HTMLDivElement>(null);
  useInertBackground(frame);
  const query = typed.trim();
  const delay = useTypingDelay(query, 150);
  useEffect(() => {
    let live = true;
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
          setFailed(false);
        })
        .catch(() => {
          if (live) setFailed(true);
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
  const groups: Group[] = [
    {
      name: "Findings",
      entries: [
        ...matches.map((item) => ({
          id: item.id,
          label: item.title,
          icon: (
            <FindingStateMark
              state={queue!.workflow.find(
                (state) => state.key === (item.queueState || "triage"),
              )}
              workflow={queue!.workflow}
            />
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
      name: "Go to",
      entries: actions
        .filter((action) => has(action.label))
        .map((action) => ({
          id: action.label,
          label: action.label,
          icon: action.icon,
          open: action.select,
        })),
    },
  ].filter((group) => group.entries.length);
  const entries = groups.flatMap((group) => group.entries);
  const active = entries[Math.min(at, entries.length - 1)];
  const option = (entry: Entry) => `${id}-${entry.id.replace(/\W/g, "-")}`;
  const choose = (entry: Entry) => {
    close();
    // The palette lets go of the focus before the next screen takes it.
    requestAnimationFrame(entry.open);
  };
  const activeOption = active ? option(active) : undefined;
  useEffect(() => {
    if (activeOption)
      list.current
        ?.querySelector(`#${CSS.escape(activeOption)}`)
        ?.scrollIntoView({ block: "nearest" });
  }, [activeOption]);
  return (
    <Dialog.Root open onOpenChange={(open) => !open && close()}>
      <Dialog className="palette">
        <div
          ref={setFrame}
          className="palette-frame"
          onKeyDown={containTabFocus}
        >
          <Dialog.Title className="sr-only">Search</Dialog.Title>
          <div className="palette-field">
            <FindIcon size={17} />
            {/* design-system: native input: the field fills the palette's top row and drives the list below. */}
            <input
              // The palette opens to be typed in.
              // oxlint-disable-next-line jsx-a11y/no-autofocus
              autoFocus
              type="search"
              role="combobox"
              aria-label="Search findings, agents, projects and pages"
              aria-expanded
              aria-controls={`${id}-list`}
              aria-activedescendant={activeOption}
              placeholder="Search"
              maxLength={200}
              value={typed}
              onChange={(event) => {
                setTyped(event.target.value);
                setAt(0);
              }}
              onKeyDown={(event) => {
                const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
                if (step && entries.length) {
                  event.preventDefault();
                  setAt(
                    (Math.min(at, entries.length - 1) + step + entries.length) %
                      entries.length,
                  );
                } else if (event.key === "Enter" && active) {
                  event.preventDefault();
                  choose(active);
                }
              }}
            />
          </div>
          <div
            ref={list}
            id={`${id}-list`}
            className="palette-list"
            role="listbox"
            aria-label="Results"
          >
            {groups.map((group) => (
              <div role="group" aria-label={group.name} key={group.name}>
                <div className="arc-menu-label" aria-hidden="true">
                  {group.name}
                </div>
                {group.entries.map((entry) => (
                  <div
                    key={entry.id}
                    id={option(entry)}
                    role="option"
                    aria-selected={entry === active}
                    className="arc-item"
                    data-highlighted={entry === active || undefined}
                    onPointerMove={() => {
                      const index = entries.indexOf(entry);
                      if (index !== at) setAt(index);
                    }}
                    onClick={() => choose(entry)}
                  >
                    {entry.icon}
                    <span className="palette-label">{entry.label}</span>
                  </div>
                ))}
              </div>
            ))}
          </div>
          {failed ? (
            <p className="palette-note" role="alert">
              Findings could not be searched. Try again.
            </p>
          ) : !entries.length && found?.query === query ? (
            <p className="palette-note" role="status">
              Nothing matches “{query}”.
            </p>
          ) : null}
        </div>
      </Dialog>
    </Dialog.Root>
  );
}
