"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { navigationItems } from "../../web/navigation-items.ts";
import { BugIcon, SettingsIcon, SidebarIcon } from "../../web/icons.tsx";
import { InboxRow } from "./console-inbox.tsx";
import { Dialog, Field } from "./console-dialog.tsx";
import type { Search } from "./console-details.tsx";
import {
  consoleDemo,
  findings as FINDINGS,
  runs as RUNS,
  agents as AGENTS,
} from "./content/demo.ts";
import { settingsPages } from "./content/settings.ts";
import type {
  Finding,
  FindingStatus,
  Fixed,
  FixState,
  Project,
  Run,
} from "./content/types.ts";
import { takeAskedView, VIEW_EVENT } from "./action-link.tsx";
import { Chips, Filter, type FilterGroup } from "./console-filter.tsx";
import { FindingPane, FixPane } from "./console-finding.tsx";
import {
  Menu,
  MenuChoices,
  MenuItem,
  MenuLine,
  Submenu,
} from "./console-menu.tsx";
import {
  Button,
  FixRow,
  Group,
  outcome,
  pending,
  RunRow,
  stateOf,
  type ConsoleState,
  type Place,
} from "./console-parts.tsx";
import type { Prefs } from "./console-settings.tsx";
import { Icon } from "./icons.tsx";
import { useOnScreen } from "./motion.tsx";

/* Not needed for the first look: runs and search come once the console is in view, the rest when it is opened. */
const details = () => import("./console-details.tsx");
const diffs = () => import("./console-diff.tsx");
const agentViews = () => import("./console-agents.tsx");
const settings = () => import("./console-settings.tsx");
const newProject = () => import("./console-project.tsx");
type Load<T extends () => Promise<unknown>> = Awaited<ReturnType<T>> | null;

const phoneTabs = [
  ...navigationItems,
  { path: "settings", label: "Settings", icon: SettingsIcon },
];
const TYPES = {
  name: "Severity",
  options: ["Critical", "High", "Medium", "Low"],
};
const RUN_FILTERS = [
  { name: "Show", options: ["Found bugs", "Did not finish"] },
];
const READ = FINDINGS.slice(3).map((f) => f.id);
const START = Object.fromEntries(
  FINDINGS.map((f) => [f.id, f.status]),
) as Record<string, FindingStatus>;
const FIXES = Object.fromEntries(
  FINDINGS.flatMap((f) => (f.fix ? [[f.id, f.fix.state]] : [])),
) as Record<string, FixState>;

const tool =
  "flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-[0.4375rem] text-[#a4a4a2] transition-colors hover:bg-white/[0.035] hover:text-white max-lg:size-11";
const navRow =
  "flex h-[2rem] w-full cursor-pointer items-center gap-[0.625rem] rounded-[0.4375rem] px-2 text-left transition-colors duration-100 focus-visible:-outline-offset-2";
const navLook = (on: boolean) =>
  on
    ? "bg-white/[0.07] text-white"
    : "text-[#a4a4a2] hover:bg-white/[0.035] hover:text-white";
const bar =
  "flex h-12 lg:h-11 shrink-0 items-center gap-2 border-b border-line px-4";

/** From this width the inbox shows its list and the open finding side by side. */
const isWide = () => window.matchMedia("(min-width: 1024px)").matches;

/** When a run took place, counted back from the moment the page opened. */
function dateOf(run: Run, now: number) {
  const date = new Date(now);
  const n = parseInt(run.when) || 0;
  const days = run.when.endsWith("d") ? n : 0;
  // days are counted back from the last time the clock started a run
  if (run.kind !== "scheduled") date.setDate(date.getDate() - days);
  if (run.at) {
    const [h, m] = run.at.split(":").map(Number);
    date.setHours(h!, m);
    if (date.getTime() > now) date.setDate(date.getDate() - 1);
  } else if (!days)
    date.setMinutes(date.getMinutes() - n * (run.when.endsWith("h") ? 60 : 1));
  if (run.kind === "scheduled") date.setDate(date.getDate() - days);
  return date;
}
function dayOf(date: Date, now: number) {
  const days = Math.round(
    (new Date(now).setHours(0, 0, 0, 0) - new Date(date).setHours(0, 0, 0, 0)) /
      864e5,
  );
  return days === 0
    ? "Today"
    : days === 1
      ? "Yesterday"
      : date.toLocaleDateString("en-US", {
          weekday: "long",
          month: "long",
          day: "numeric",
        });
}
const clock = (date: Date) =>
  date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });

/** Where the console is, and the project it is narrowed to, if any. */
type Stop = { place: Place; only: string | null };

export function ConsoleDemo() {
  const frame = useRef<HTMLDivElement>(null);
  const main = useRef<HTMLDivElement>(null);
  const onScreen = useOnScreen(frame);

  const [trail, setTrail] = useState<Stop[]>([
    { place: "findings", only: null },
  ]);
  const [status, setStatuses] = useState(START);
  /** Set in the browser, before anything that shows a time is opened. */
  const [now, setNow] = useState(0);
  /** Chosen in the filter menu of the inbox, or of the runs. */
  const [picked, setPicked] = useState<string[]>([]);
  const [runQuery, setRunQuery] = useState("");
  const [runProject, setRunProject] = useState("");
  const [projects, setProjects] = useState<Project[]>(consoleDemo.projects);
  const [workspace, setWorkspace] = useState<string>(consoleDemo.workspace);
  const [prefs, setPrefs] = useState<Prefs | null>(null);
  const [projectsOpen, setProjectsOpen] = useState(true);
  const [searchOptions, setSearchOptions] = useState<Search>({
    type: "all",
    query: "",
    projects: [],
  });
  const [collapsed, setCollapsed] = useState(false);
  const [profile, setProfile] = useState("Your profile");
  const [editing, setEditing] = useState<string>();
  const [read, setRead] = useState(READ);
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [started, setStarted] = useState<"no" | "running" | "done">("no");
  const [live, setLive] = useState(true);
  const [said, setSaid] = useState("");
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [fixes, setFixes] = useState(FIXES);
  const [waiting, setWaiting] = useState<string[]>([]);
  const [issues, setIssues] = useState<Record<string, string>>({});
  /** What was just done, for a few seconds. */
  const [toast, setToast] = useState<string | null>(null);
  const [values, setValues] = useState<Record<string, number>>({});
  const [inner, setInner] = useState<Load<typeof details>>(null);
  const [fix, setFix] = useState<Load<typeof diffs>>(null);
  const [crew, setCrew] = useState<Load<typeof agentViews>>(null);
  const [setup, setSetup] = useState<Load<typeof settings>>(null);
  const [creator, setCreator] = useState<Load<typeof newProject>>(null);
  const [creating, setCreating] = useState(false);

  const { place, only: project } = trail[trail.length - 1]!;
  const [view, id] = place.split("/") as [string, string?];
  /** How the last move was made: where to put focus and scroll once the new view is there. */
  const moved = useRef<{
    row?: string;
    top?: number;
    keep?: boolean;
    fromLink?: boolean;
  } | null>(null);
  const tops = useRef<Record<Place, number>>({});
  const searching = view === "search";
  const inbox = useRef<HTMLUListElement>(null);
  const [preview, setPreview] = useState(true);
  const snapshot = useCallback(
    () => ({
      trail,
      picked,
      runProject,
      runQuery,
      searchOptions,
      preview,
      scroll: main.current?.scrollTop,
      list: inbox.current?.scrollTop,
    }),
    [trail, picked, runProject, runQuery, searchOptions, preview],
  );

  // Leave the page URL and document scrolling to the browser. Preserve Next's own history fields.
  const navigate = useCallback(
    (next: Stop[], replace = false) => {
      const here = snapshot();
      const entry = { ...history.state, consoleView: here };
      if (!replace) history.replaceState(entry, "");
      setPreview(false);
      const state = {
        ...entry,
        consoleView: {
          ...here,
          trail: next,
          preview: false,
          scroll: 0,
          list: 0,
        },
      };
      if (replace) history.replaceState(state, "");
      else history.pushState(state, "");
      setTrail(next);
    },
    [snapshot],
  );
  useEffect(() => {
    const restore = (e: PopStateEvent) => {
      const saved: ReturnType<typeof snapshot> | undefined =
        e.state?.consoleView;
      if (!saved) return;
      setPreview(saved.preview);
      setPicked(saved.picked);
      setSearchOptions(saved.searchOptions);
      setRunProject(saved.runProject);
      setRunQuery(saved.runQuery);
      setCreating(false);
      setEditing(undefined);
      moved.current = { row: id, top: saved.scroll, fromLink: true };
      setTrail(saved.trail);
      requestAnimationFrame(() => {
        if (inbox.current) inbox.current.scrollTop = saved.list ?? 0;
      });
    };
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, [id]);

  const remember = useCallback(() => {
    if (main.current) tops.current[place] = main.current.scrollTop;
  }, [place]);
  const go = useCallback(
    (to: Place, only?: string) => {
      remember();
      if (to === place && !only) return;
      moved.current = {};
      const [kind, item] = to.split("/");
      const within =
        kind === "runs"
          ? RUNS.find((r) => r.id === item)?.project
          : kind === "agents"
            ? AGENTS.find((a) => a.id === item)?.project
            : FINDINGS.find((f) => f.id === item)?.project;
      // a project stays open only for what is inside it, and behind the settings
      navigate([
        ...trail.slice(-30),
        {
          place: to,
          only:
            only ??
            (kind === "settings" || within === project ? project : null),
        },
      ]);
    },
    [place, project, remember, trail, navigate],
  );
  const back = useCallback(() => {
    remember();
    if (
      trail.length > 1 &&
      history.state?.consoleView?.trail.length === trail.length
    ) {
      history.back();
      return;
    }
    const to =
      trail.length > 1
        ? trail[trail.length - 2]!
        : { place: view, only: project };
    moved.current = { row: id, top: tops.current[to.place] };
    navigate(trail.length > 1 ? trail.slice(0, -1) : [to], true);
  }, [id, project, remember, trail, view, navigate]);
  /** Another finding in the open pane, without a step to go back through. */
  const swap = (fid: string, keep: boolean) => {
    if (fid === id) return;
    moved.current = { keep };
    navigate(
      [...trail.slice(0, -1), { place: `findings/${fid}`, only: project }],
      Boolean(id),
    );
  };
  /** From the sidebar: a fresh start for that view, and focus stays on the sidebar. */
  const visit = (to: Place, only: string | null = null) => {
    remember();
    setPicked([]);
    setRunQuery("");
    setRunProject("");
    moved.current = { keep: isWide() };
    navigate([{ place: to, only }]);
  };

  // Links elsewhere on the page can open a place in the console.
  useEffect(() => {
    const open = (to: Place, fromLink: boolean) => {
      setPreview(false);
      setPicked([]);
      setRunQuery("");
      setRunProject("");
      moved.current = { keep: true, fromLink };
      setTrail(
        (to.includes("/") ? [to.split("/")[0]!, to] : [to]).map((p) => ({
          place: p,
          only: null,
        })),
      );
    };
    const hear = (e: Event) => {
      const asked = takeAskedView();
      open(asked ?? (e as CustomEvent<string>).detail, asked !== undefined);
    };
    const asked = takeAskedView();
    if (asked) queueMicrotask(() => open(asked, true));
    window.addEventListener(VIEW_EVENT, hear);
    return () => window.removeEventListener(VIEW_EVENT, hear);
  }, []);

  // After a move: back to the row you came from, or on to the new title. The page itself stays put.
  useEffect(() => {
    const move = moved.current;
    if (!move) return;
    moved.current = null;
    const seen = (selector: string) =>
      [
        ...(frame.current?.querySelectorAll<HTMLElement>(selector) ?? []),
      ].findLast((el) => el.offsetParent);
    const arrive = () => {
      if (main.current) main.current.scrollTop = move.top ?? 0;
      if (!move.keep)
        (
          (move.row && seen(`[data-row="${move.row}"]`)) ||
          seen("[data-title]")
        )?.focus({ preventScroll: true });
      // A link outside the console already scrolls the page.
      if (move.fromLink) return;
      // On phones the console is as tall as its content, so start the new view at its top.
      const top = frame.current?.getBoundingClientRect().top ?? 0;
      if (!isWide() && top < 0 && !move.row)
        window.scrollBy({ top: top - 72, behavior: "instant" });
    };
    const to = place.split("/")[0];
    const load =
      to === "agents"
        ? agentViews().then(setCrew)
        : to === "settings"
          ? settings().then(setSetup)
          : to === "runs" && place.includes("/")
            ? details().then(setInner)
            : null;
    if (load) void load.then(() => requestAnimationFrame(arrive));
    else arrive();
  }, [place, trail]);

  useEffect(() => {
    if (!onScreen) return;
    void diffs().then(setFix);
    void details().then((loaded) => {
      setNow(Date.now());
      setInner(loaded);
    });
  }, [onScreen]);
  // one run is under way when the page opens, and finishes in its own row
  useEffect(() => {
    if (!onScreen || !live) return;
    const timer = window.setTimeout(() => setLive(false), 14000);
    return () => clearTimeout(timer);
  }, [onScreen, live]);
  useEffect(() => {
    if (started !== "running") return;
    const timer = window.setTimeout(() => {
      setStarted("done");
      setSaid("Run completed. No bugs found.");
    }, 4000);
    return () => clearTimeout(timer);
  }, [started]);

  const runs = RUNS.filter((r) => !r.starts || started !== "no").map((r) =>
    // the last nightly run is always at the same hour, so how long ago it was depends on the time now
    r.kind === "scheduled" && r.when.endsWith("h")
      ? {
          ...r,
          when: `${Math.max(1, Math.round((now - dateOf(r, now).getTime()) / 36e5))}h`,
        }
      : r,
  );
  const nightly = runs.find((r) => r.kind === "scheduled");
  const findings: Finding[] = FINDINGS.map((f) => ({
    ...f,
    status: status[f.id]!,
    age: nightly?.findings.includes(f.id) ? nightly.when : f.age,
    // moved by hand, it is no longer closed for the reason Lux gave
    closed:
      status[f.id] === "invalid" && reasons[f.id]
        ? `Not a bug: ${reasons[f.id]}`
        : status[f.id] === f.status
          ? f.closed
          : undefined,
    fix: f.fix && { ...f.fix, state: fixes[f.id]! },
  }));
  const drafts = findings.filter((f): f is Fixed => Boolean(f.fix));
  const running = (r: Run) =>
    r.live ? live : Boolean(r.starts) && started === "running";
  const open = findings.filter((f) => pending(f.status));
  const names = projects.map((p) => p.name);
  const any = (options: string[], value: string) =>
    !options.some((o) => picked.includes(o)) || picked.includes(value);
  const matching = findings.filter(
    (f) =>
      any(TYPES.options, f.severity) &&
      any(names, f.project) &&
      (!project || f.project === project),
  );
  /** The list holds what is open. A project shows everything found in it. */
  const list = project
    ? matching
    : matching.filter((f) => pending(f.status) !== picked.includes("Done"));

  const chosen = findings.find((f) => f.id === id);
  // Keep the homepage story open on first paint. Returning to Findings opens the inbox.
  const shown = chosen ?? (preview ? list[0] : undefined);
  const unread = open.filter((f) => !read.includes(f.id)).length;
  const reading = view === "findings" ? shown?.id : undefined;
  useEffect(() => {
    if (!reading || (!id && !isWide())) return;
    setRead((old) => (old.includes(reading) ? old : [...old, reading]));
  }, [reading, id]);
  const at = list.findIndex((f) => f.id === shown?.id);

  /** The button that was pressed may be gone, so focus waits at the title. */
  const catchFocus = () =>
    requestAnimationFrame(() => {
      if (document.activeElement === document.body)
        [
          ...(frame.current?.querySelectorAll<HTMLElement>("[data-title]") ??
            []),
        ]
          .findLast((el) => el.offsetParent)
          ?.focus({ preventScroll: true });
    });
  /** Out of the list, and on to the next one that is open. */
  const leave = (fid: string) => {
    if (
      view !== "findings" ||
      shown?.id !== fid ||
      project ||
      picked.includes("Done")
    )
      return;
    const at = list.findIndex((f) => f.id === fid);
    const rest = [...list.slice(at + 1), ...list.slice(0, Math.max(at, 0))];
    moved.current = {};
    navigate(
      (rest.length
        ? ["findings", `findings/${rest[0]!.id}`]
        : ["findings"]
      ).map((p) => ({ place: p, only: project })),
      true,
    );
  };
  const say = (text: string) => {
    setToast(text);
    setSaid(text);
  };
  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 3500);
    return () => clearTimeout(timer);
  }, [toast]);

  const notice = toast && (
    <p className="pop flex min-h-10 items-center justify-between gap-2 rounded-[0.625rem] border border-white/[0.12] bg-[#1a1a1a] py-1 pl-3 pr-1.5 leading-[1.4] text-[#dcdcda]">
      {toast}
    </p>
  );
  /** On a phone an open finding shows the notice above its buttons. */
  const paneOpen =
    (view === "findings" || view === "reviews") && Boolean(chosen);

  const app: ConsoleState = {
    notice,
    Diffs: fix?.Diffs,
    findings,
    runs,
    go: (place) =>
      place.startsWith("settings/") ? openSettings(place.slice(9)) : go(place),
    back,
    notes,
    running,
    values,
    waiting,
    issues,
    start: () => {
      if (started === "no") setStarted("running");
      go(`runs/${newRun.id}`);
    },
    move: (fid, to, reason) => {
      if (reason) setReasons((all) => ({ ...all, [fid]: reason }));
      if (status[fid] === to) return;
      setStatuses((all) => ({ ...all, [fid]: to }));
      setWaiting((all) => all.filter((x) => x !== fid));
      say(`Moved to ${stateOf(to).name}`);
      if (!pending(to)) leave(fid);
      catchFocus();
    },
    markFixed: (fid, on) => {
      setWaiting((all) => (on ? [...all, fid] : all.filter((x) => x !== fid)));
      say(on ? "Marked fixed" : "Undone");
    },
    makeIssue: (fid) => {
      const issue = `SHOP-${212 + Object.keys(issues).length}`;
      setIssues((all) => ({ ...all, [fid]: issue }));
      say("Linear issue created");
      catchFocus();
    },
    decide: (fid, to, note) => {
      const pr = FINDINGS.find((f) => f.id === fid)?.fix?.pr;
      setFixes((all) => ({ ...all, [fid]: to }));
      if (note) setNotes((all) => ({ ...all, [fid]: note }));
      say(
        to === "merged"
          ? `Merged pull request ${pr} to main`
          : to === "closed"
            ? `Closed pull request ${pr}`
            : "Changes requested",
      );
      catchFocus();
    },
    setValue: (key, value) => setValues((v) => ({ ...v, [key]: value })),
    projects,
    workspace,
    rename: setWorkspace,
    say,
  };

  const startProject = () => {
    void newProject().then(setCreator);
    setCreating(true);
  };

  const reset = () => {
    setStatuses(START);
    setRead(READ);
    setReasons({});
    setStarted("no");
    setFixes(FIXES);
    setWaiting([]);
    setIssues({});
    setNotes({});
    setToast(null);
    setValues({});
    setPrefs(null);
    setProjects(consoleDemo.projects);
    setWorkspace(consoleDemo.workspace);
    setSaid("Refreshed.");
    visit("findings");
  };

  const needle = runQuery.trim().toLowerCase();
  const days = new Map<string, (Run & { date: Date })[]>();
  for (const r of runs
    .map((r) => ({ ...r, date: dateOf(r, now) }))
    .filter(
      (r) =>
        (!runProject || r.project === runProject) &&
        (!picked.length ||
          (picked.includes("Found bugs") && r.findings.length > 0) ||
          (picked.includes("Did not finish") && r.stopped)) &&
        `${r.pr ?? ""} ${r.tested} ${r.title} ${outcome(r, findings, running(r)).text}`
          .toLowerCase()
          .includes(needle),
    )
    .sort((a, b) => b.date.getTime() - a.date.getTime())) {
    const day = dayOf(r.date, now);
    days.set(day, [...(days.get(day) ?? []), r]);
  }
  const run = runs.find((r) => r.id === id);
  const newRun = RUNS.find((r) => r.id === consoleDemo.newRun) as Run;
  const viewName = navigationItems.find((v) => v.path === view)?.label ?? "";
  const crumb =
    view === "reviews"
      ? chosen?.fix?.pr
      : (run?.pr ?? run?.title ?? AGENTS.find((a) => a.id === id)?.name);

  const search = () => {
    if (searching)
      frame.current
        ?.querySelector<HTMLInputElement>('[role="search"] input')
        ?.focus();
    else go("search");
  };

  const pick = (e: MouseEvent, fid: string) => {
    if (!isWide()) return go(`findings/${fid}`);
    swap(fid, true);
    // Enter on a row goes into the finding, a click only opens it
    if (e.detail === 0)
      requestAnimationFrame(() =>
        main.current
          ?.querySelector<HTMLElement>("[data-title]")
          ?.focus({ preventScroll: true }),
      );
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      if (!searching) search();
      return;
    }
    const target = e.target as HTMLElement;
    // menus open outside the console and look after their own keys
    if (!frame.current?.contains(target)) return;
    const typing = target.matches("input,textarea,select,[contenteditable]");
    if (
      !typing &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.altKey &&
      (e.key === "/" || (e.key === "[" && isWide()))
    ) {
      e.preventDefault();
      if (e.key === "/") search();
      else setCollapsed((c) => !c);
      return;
    }
    if (e.key === "Escape") {
      if (searching) back();
      else if (trail.length > 1 || (id && (view !== "findings" || !isWide())))
        back();
      else if (shown)
        frame.current
          ?.querySelector<HTMLElement>(`[data-inbox] [data-row="${shown.id}"]`)
          ?.focus({ preventScroll: true });
      return;
    }
    if (
      searching ||
      typing ||
      target.hasAttribute("data-finding-status") ||
      (e.key !== "ArrowDown" && e.key !== "ArrowUp")
    )
      return;
    // with the finding's title focused, the arrows still move through the inbox
    const inbox =
      view === "findings" &&
      isWide() &&
      (target.hasAttribute("data-title") || target.closest("[data-inbox]"));
    const group = inbox
      ? frame.current?.querySelector("[data-inbox]")
      : target.closest("[data-keys]");
    // in a long view the arrows scroll, unless a row is focused
    if (!group || (id && !inbox && !target.hasAttribute("data-row"))) return;
    const rows = [...group.querySelectorAll<HTMLElement>("[data-row]")].filter(
      (r) => r.offsetParent,
    );
    if (!rows.length) return;
    e.preventDefault();
    const now = inbox
      ? rows.findIndex((r) => r.dataset.row === shown?.id)
      : rows.indexOf(target);
    const next =
      rows[
        now < 0
          ? 0
          : Math.max(
              0,
              Math.min(rows.length - 1, now + (e.key === "ArrowDown" ? 1 : -1)),
            )
      ]!;
    next.focus({ preventScroll: Boolean(inbox) });
    if (inbox && next.dataset.row) {
      next.scrollIntoView({ block: "nearest", behavior: "instant" });
      swap(next.dataset.row, true);
    }
  };

  const toggle = (option: string) =>
    setPicked((p) =>
      p.includes(option) ? p.filter((x) => x !== option) : [...p, option],
    );
  const filter = (groups: FilterGroup[]) => (
    <Filter
      label={view === "findings" ? "Filter and view" : "Filter"}
      groups={groups}
      picked={picked}
      onPick={toggle}
    />
  );
  const clear = () => {
    setPicked([]);
    setRunQuery("");
    setRunProject("");
  };
  const empty = (text: string) => (
    <div className="flex flex-col items-start gap-3 px-4 py-4">
      <p className="text-[#9a9a98]">{text}</p>
      <Button onClick={clear}>Clear filter</Button>
    </div>
  );
  /** Between settings pages there is nothing to go back through on a wide screen: the list stays in view. */
  const openSettings = (page: string) => {
    if (!isWide() || view !== "settings") return go(`settings/${page}`);
    moved.current = { keep: true };
    setTrail((t) => [
      ...t.slice(0, -1),
      { place: `settings/${page}`, only: project },
    ]);
  };
  const settingsLink = (p: (typeof settingsPages)[number]) => {
    const on = view === "settings" && p.id === (id ?? "workspace");
    return (
      <button
        key={p.id}
        type="button"
        data-row={p.id}
        aria-current={on ? "page" : undefined}
        onClick={() => openSettings(p.id)}
        className={`${navRow} max-lg:h-12 max-lg:rounded-none max-lg:border-b max-lg:border-white/[0.05] max-lg:px-4 ${on ? "lg:bg-white/[0.07] lg:text-white" : "text-[#a4a4a2] hover:bg-white/[0.035] hover:text-white"}`}
      >
        <Icon name={p.icon} className="size-[1.0625rem] shrink-0" />
        {p.name}
      </button>
    );
  };
  const backButton = (
    <button
      type="button"
      aria-label="Back"
      data-tip="Back"
      onClick={back}
      className={`relative -ml-2 ${tool}`}
    >
      <Icon name="back" className="size-[1.0625rem]" />
    </button>
  );
  const nothing = open.length ? (
    empty("No finding matches this filter.")
  ) : (
    <div className="flex h-full flex-col items-center justify-center px-6 py-20 text-center">
      <span className="flex size-14 items-center justify-center rounded-full border border-white/[0.14] text-success">
        <Icon name="check" className="size-6" stroke={1.8} />
      </span>
      <h3
        data-title
        tabIndex={-1}
        className="serif mt-5 text-[2rem] leading-[1.1] text-ink outline-none"
      >
        Nothing open
      </h3>
      <p className="mt-2 max-w-[22rem] leading-[1.5] text-[#9a9a98]">
        New findings land here with the next run.
      </p>
      <div className="mt-6 flex flex-wrap justify-center gap-2">
        <Button onClick={reset}>Refresh</Button>
        <Button strong onClick={() => go("reviews")}>
          See the fixes
        </Button>
      </div>
    </div>
  );

  const runSearch = (
    <>
      <Icon name="search" className="size-4 shrink-0" />
      <input
        type="search"
        value={runQuery}
        onChange={(e) => setRunQuery(e.target.value)}
        aria-label="Search runs"
        placeholder="Search runs"
        className="h-full min-w-0 flex-1 bg-transparent text-ink outline-none placeholder:text-[#858585] max-lg:text-[16px] [&::-webkit-search-cancel-button]:hidden"
      />
      {runQuery && (
        <button
          type="button"
          aria-label="Clear search"
          onClick={(e) => {
            setRunQuery("");
            e.currentTarget.parentElement
              ?.querySelector("input")
              ?.focus({ preventScroll: true });
          }}
          className="flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-[0.25rem] transition-colors hover:text-white max-lg:size-9"
        >
          <Icon name="close" className="size-[0.875rem]" stroke={2} />
        </button>
      )}
    </>
  );

  /** A project that was just added has nothing to show, and says so. */
  const noRuns = (name: string) => (
    <div className="px-4 py-5 leading-[1.5]">
      <p className="font-medium text-[#ededeb]">No runs yet</p>
      <p className="text-[#9a9a98]">
        Run an agent on {projects.find((p) => p.name === name)?.repo}, or give
        one a schedule.
      </p>
    </div>
  );
  const isNew = project !== null && !runs.some((r) => r.project === project);
  const inSettings = view === "settings";

  let body: ReactNode;
  if (searching)
    body = inner && (
      <inner.SearchPage
        app={app}
        search={searchOptions}
        change={setSearchOptions}
        openProject={(p) => go("findings", p)}
        read={read}
      />
    );
  else if (inSettings)
    body = (
      <>
        <div className={`${bar} lg:hidden`}>
          {backButton}
          <p className="font-medium text-[#ededeb]">Settings</p>
        </div>
        {!id && (
          <ul className="lg:hidden">
            {settingsPages.map((p) => (
              <li key={p.id}>{settingsLink(p)}</li>
            ))}
          </ul>
        )}
        <div
          ref={main}
          className={`console-main min-h-0 flex-1 lg:overflow-y-auto ${id ? "" : "max-lg:hidden"}`}
        >
          {setup && (
            <setup.SettingsView
              key={id}
              page={id ?? "workspace"}
              app={app}
              prefs={prefs}
              onPrefs={setPrefs}
            />
          )}
        </div>
      </>
    );
  else if (isNew)
    body = (
      <>
        <div className={bar}>
          <h3
            data-title
            tabIndex={-1}
            className="font-ui font-medium text-[#ededeb] outline-none"
          >
            {project}
          </h3>
        </div>
        {noRuns(project)}
      </>
    );
  else if (view === "findings")
    body = (
      <div className="min-h-0 flex-1 lg:grid lg:grid-cols-[min(40%,27rem)_minmax(0,1fr)]">
        <div
          className={`flex min-h-0 min-w-0 flex-col border-line lg:border-r ${id ? "max-lg:hidden" : ""}`}
        >
          <div className={`${bar} justify-between pl-6! lg:pr-2`}>
            <h3
              data-title={id ? undefined : true}
              tabIndex={-1}
              className="truncate font-ui font-medium text-[#ededeb] outline-none"
            >
              {project ?? "Findings"}
            </h3>
            {filter(
              project
                ? [TYPES]
                : [
                    { name: "Show", toggle: ["Open", "Done"] },
                    TYPES,
                    { name: "Project", options: names },
                  ],
            )}
          </div>
          <Chips picked={picked} onRemove={toggle} />
          <ul
            ref={inbox}
            data-inbox
            data-keys
            className="console-main min-h-0 flex-1 lg:overflow-y-auto"
          >
            {list.map((f) => (
              <InboxRow
                key={f.id}
                finding={f}
                unread={!read.includes(f.id)}
                active={shown?.id === f.id}
                checking={waiting.includes(f.id)}
                onPick={(e) => pick(e, f.id)}
              />
            ))}
          </ul>
          {!list.length && (
            <div className={open.length ? "" : "lg:hidden"}>{nothing}</div>
          )}
        </div>
        <div
          className={`flex min-h-0 min-w-0 flex-col ${id ? "" : "max-lg:hidden"}`}
        >
          {shown && (
            <div
              className={`${bar} @container !gap-1 !px-2 lg:!px-4 text-[max(0.8125rem,13px)]`}
            >
              <button
                type="button"
                onClick={back}
                aria-label="Findings"
                className="flex h-11 min-w-11 shrink-0 cursor-pointer items-center text-[#a4a4a2] hover:text-white lg:hidden"
              >
                <Icon name="back" className="size-4" />
                Findings
              </button>
              <span className="truncate text-[#858585] max-lg:hidden">
                {shown.project}
              </span>
              <Icon
                name="chevron"
                className="size-4 shrink-0 text-[#858585] @max-[18rem]:hidden"
              />
              <span className="truncate font-medium text-[#ededeb] @max-[18rem]:hidden">
                <span className="sm:hidden">
                  {shown.page.split("/").at(-1)}
                </span>
                <span className="max-sm:hidden">{shown.page}</span>
              </span>
              <span className="ml-2 text-[#858585] max-lg:hidden">
                {shown.id}
              </span>
              {at >= 0 && (
                <div className="ml-auto flex shrink-0 items-center">
                  <span className="mr-1 whitespace-nowrap tabular-nums text-[#858585]">
                    {at + 1} of {list.length}
                  </span>
                  {[-1, 1].map((step) => (
                    <button
                      key={step}
                      type="button"
                      aria-label={
                        step < 0 ? "Previous finding" : "Next finding"
                      }
                      disabled={!list[at + step]}
                      onClick={() => swap(list[at + step]!.id, true)}
                      className={`${tool} disabled:cursor-default disabled:opacity-40`}
                    >
                      <Icon
                        name="open"
                        className={`size-[1.0625rem] ${step < 0 ? "rotate-180" : ""}`}
                      />
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
          <div
            ref={main}
            className="console-main min-h-0 flex-1 lg:overflow-y-auto"
          >
            {shown ? (
              <FindingPane key={shown.id} finding={shown} app={app} />
            ) : !open.length ? (
              nothing
            ) : (
              <div className="flex h-full flex-col items-center justify-center gap-4 text-[#858585]">
                <BugIcon size={72} strokeWidth={0.4} />
                <span>
                  {unread} unread {unread === 1 ? "finding" : "findings"}
                </span>
              </div>
            )}
          </div>
        </div>
      </div>
    );
  else {
    let rows: ReactNode = null; // the inner screens may still be on their way
    if (id) {
      const fix = drafts.find((f) => f.id === id);
      if (view === "reviews" && fix)
        rows = <FixPane key={id} finding={fix} app={app} />;
      else if (inner && run)
        rows = <inner.RunView key={id} run={run} app={app} />;
      else if (crew && view === "agents")
        rows = <crew.AgentView key={id} id={id} app={app} />;
    } else if (view === "agents")
      rows = crew && <crew.AgentsView app={app} only={project} />;
    else if (view === "runs")
      rows = days.size
        ? [...days].map(([day, some]) => (
            <Group key={day} title={day}>
              {some.map((r) => (
                <RunRow
                  key={r.id}
                  run={r}
                  findings={findings}
                  running={running(r)}
                  time={r.when === "now" && !r.live ? "now" : clock(r.date)}
                  go={go}
                />
              ))}
            </Group>
          ))
        : !runProject || runs.some((r) => r.project === runProject)
          ? empty("No run matches.")
          : noRuns(runProject);
    else {
      // a pull request stands where its latest commit does
      const pulls = runs.filter(
        (r, i) => r.pr && runs.findIndex((x) => x.pr === r.pr) === i,
      );
      rows = (
        <>
          <Group title="Fixes" count={drafts.length}>
            {drafts.map((f) => (
              <FixRow key={f.id} finding={f} go={go} />
            ))}
          </Group>
          <Group title="Tests" count={pulls.length}>
            {pulls.map((r) => (
              <RunRow
                key={r.id}
                run={r}
                findings={findings}
                running={running(r)}
                time={r.when}
                go={go}
              />
            ))}
          </Group>
        </>
      );
    }
    body = (
      <>
        <div className={`${bar} ${id ? "lg:pl-7" : ""}`}>
          {id && backButton}
          {crumb ? (
            <p className="flex items-center gap-[0.4375rem] whitespace-nowrap">
              <button
                type="button"
                onClick={() => go(view)}
                className="cursor-pointer rounded-[0.25rem] text-[#a4a4a2] transition-colors hover:text-white"
              >
                {viewName}
              </button>
              <Icon
                name="chevron"
                className="size-[0.8125rem] text-[#5e5e5e]"
              />
              <span className="font-medium text-[#ededeb]">{crumb}</span>
            </p>
          ) : (
            <h3
              data-title
              tabIndex={-1}
              className="font-ui font-medium text-[#ededeb] outline-none"
            >
              {viewName}
            </h3>
          )}
          {!id && view === "runs" && (
            <div className="ml-auto flex items-center gap-1">
              <label className="flex h-8 w-[13rem] cursor-text items-center gap-2 rounded-[0.4375rem] px-2 text-[#9a9a9a] transition-colors focus-within:bg-white/[0.05] hover:bg-white/[0.05] max-sm:hidden">
                {runSearch}
              </label>
              <Menu
                label="Project"
                className="min-w-[13.5rem]"
                trigger={
                  <button
                    type="button"
                    aria-label={`Project: ${runProject || "All projects"}`}
                    className="flex h-8 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-[0.4375rem] px-2 text-[#b4b4b2] transition-colors hover:bg-white/[0.05] hover:text-white data-[state=open]:bg-white/[0.05] data-[state=open]:text-white max-lg:h-10"
                  >
                    {runProject || "All projects"}
                    <Icon
                      name="open"
                      className="size-[0.875rem] text-[#8a8a8a]"
                    />
                  </button>
                }
              >
                <MenuChoices
                  value={runProject}
                  onChange={setRunProject}
                  choices={[
                    {
                      value: "",
                      name: "All projects",
                      icon: "all",
                      count: runs.length,
                    },
                    ...names.map((p) => ({
                      value: p,
                      name: p,
                      icon: "folder" as const,
                      count: runs.filter((r) => r.project === p).length,
                    })),
                  ]}
                />
              </Menu>
              {filter(RUN_FILTERS)}
            </div>
          )}
        </div>
        {!id && view === "runs" && (
          <>
            <label className="flex h-11 cursor-text items-center gap-2 border-b border-line px-4 text-[#9a9a9a] sm:hidden">
              {runSearch}
            </label>
            <Chips picked={picked} onRemove={toggle} />
          </>
        )}
        <div
          ref={main}
          data-keys
          className="console-main min-h-0 flex-1 lg:overflow-y-auto"
        >
          {rows}
        </div>
      </>
    );
  }

  return (
    <div
      ref={frame}
      id="console"
      onKeyDown={onKeyDown}
      className={`anchor relative isolate flex min-h-[calc(100svh-6.5rem)] flex-col overflow-clip rounded-[1.25rem] border border-line-strong bg-card font-ui text-[max(0.9375rem,13px)] text-[#c4c4c2] lg:grid lg:min-h-0 lg:h-[47.25rem] lg:grid-rows-[minmax(0,1fr)] lg:bg-page lg:py-2 lg:pr-2 ${collapsed && !inSettings ? "lg:grid-cols-[4rem_minmax(0,1fr)]" : "lg:grid-cols-[13.5rem_minmax(0,1fr)]"}`}
    >
      <aside
        className={`relative flex min-w-0 flex-col lg:px-3 ${inSettings ? "lg:hidden" : ""} ${paneOpen ? "max-lg:hidden" : ""}`}
      >
        <div
          className={`flex items-center max-lg:h-14 max-lg:px-3 ${collapsed ? "lg:flex-col" : "lg:h-12"}`}
        >
          <Menu
            label={workspace}
            align="start"
            className="min-w-[13.5rem]"
            trigger={
              <button
                type="button"
                aria-label={workspace}
                className={`mr-auto flex h-8 min-w-0 cursor-pointer items-center gap-2 rounded-[0.4375rem] px-[0.4375rem] font-medium text-[#ededeb] transition-colors hover:bg-white/[0.035] data-[state=open]:bg-white/[0.07] max-lg:h-11 ${collapsed ? "lg:mx-auto" : ""}`}
              >
                <span
                  className="flex size-5 shrink-0 items-center justify-center rounded-[0.25rem] bg-cream text-[max(0.8125rem,12px)] font-[650] text-[#141414]"
                  aria-hidden="true"
                >
                  {workspace[0]}
                </span>
                <span className={`truncate ${collapsed ? "lg:hidden" : ""}`}>
                  {workspace}
                </span>
                <Icon
                  name="open"
                  className={`size-[0.875rem] shrink-0 text-[#858585] ${collapsed ? "lg:hidden" : ""}`}
                />
              </button>
            }
          >
            <Submenu label="Preferences">
              <MenuItem
                className="max-lg:hidden"
                onSelect={() => setCollapsed((c) => !c)}
              >
                {collapsed ? "Expand sidebar" : "Collapse sidebar"}
              </MenuItem>
              <MenuItem
                className="lg:hidden"
                onSelect={() =>
                  setEditing(profile === "Your profile" ? "" : profile)
                }
              >
                Edit profile
              </MenuItem>
            </Submenu>
            <MenuItem onSelect={() => go("settings/workspace")}>
              Workspace settings
            </MenuItem>
            <MenuLine />
            <Submenu label="Switch workspace">
              <MenuChoices
                value={workspace}
                choices={[{ name: workspace, value: workspace }]}
                onChange={() => visit("findings")}
              />
            </Submenu>
          </Menu>
          <Menu
            label="Run an agent"
            align="start"
            keepFocus={false}
            trigger={
              <button
                type="button"
                aria-label="Run an agent"
                data-tip="Run an agent"
                className={`relative ${tool} !rounded-full`}
              >
                <Icon name="add" className="size-[1.0625rem]" />
              </button>
            }
          >
            <p className="px-2 pb-1 pt-[0.375rem] text-[#858585]">
              {started === "no" ? "Pick an agent to run" : "Already started"}
            </p>
            <MenuItem icon="bolt" onSelect={() => app.start()}>
              {newRun.project}
            </MenuItem>
          </Menu>
          <button
            type="button"
            aria-label="Search"
            aria-keyshortcuts="/"
            aria-current={searching ? "page" : undefined}
            data-tip="Search"
            onClick={search}
            className={`relative ${tool} !rounded-full bg-white/[0.07]`}
          >
            <Icon name="search" className="size-[1.0625rem]" />
          </button>
        </div>
        <nav
          data-keys
          aria-label="Console"
          className="mt-2 flex grow flex-col gap-px max-lg:hidden"
        >
          {navigationItems.map(({ path, label, icon: Glyph }) => {
            const on = view === path && !project;
            return (
              <button
                key={path}
                type="button"
                data-row={path}
                aria-label={label}
                data-tip={collapsed ? label : undefined}
                aria-current={on ? "page" : undefined}
                onClick={() => visit(path)}
                className={`${navRow} ${navLook(on)} ${collapsed ? "justify-center" : ""}`}
              >
                <Glyph className="size-[1.0625rem] shrink-0" />
                {!collapsed && label}
                {!collapsed && path === "findings" && unread > 0 && (
                  <span
                    aria-hidden="true"
                    className="ml-auto tabular-nums text-[#858585]"
                  >
                    {unread}
                  </span>
                )}
              </button>
            );
          })}
          <div
            className={
              collapsed
                ? "hidden"
                : "min-h-0 overflow-y-auto pt-3 max-lg:hidden"
            }
          >
            <div className="flex items-center gap-1">
              <button
                type="button"
                data-row="projects"
                aria-expanded={projectsOpen}
                onClick={() => setProjectsOpen((v) => !v)}
                className={`${navRow} !gap-1 text-[#858585] hover:text-white`}
              >
                Projects
                <Icon
                  name="open"
                  className={`size-[0.875rem] transition-transform ${projectsOpen ? "" : "-rotate-90"}`}
                />
              </button>
              <button
                type="button"
                aria-label="Add repository"
                data-tip="Add repository"
                onClick={startProject}
                className={`relative ${tool}`}
              >
                <Icon name="add" className="size-[1.0625rem]" />
              </button>
            </div>
            {projectsOpen &&
              names.map((p) => (
                <button
                  key={p}
                  type="button"
                  data-row={p}
                  aria-current={project === p ? "page" : undefined}
                  onClick={() => visit("findings", p)}
                  className={`${navRow} ${navLook(project === p)}`}
                >
                  <Icon name="folder" className="size-[1.0625rem] shrink-0" />
                  <span className="truncate">{p}</span>
                </button>
              ))}
          </div>
          <div className="mt-auto pt-3">
            {collapsed ? (
              <button
                type="button"
                aria-label="Expand sidebar"
                data-tip="Expand sidebar"
                className={`relative ${tool}`}
                onClick={() => setCollapsed(false)}
              >
                <SidebarIcon />
              </button>
            ) : (
              <Menu
                label="Your profile"
                align="start"
                trigger={
                  <button
                    type="button"
                    className={`${navRow} !h-11 ${navLook(false)}`}
                  >
                    <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-[#262626]">
                      {profile[0]}
                    </span>
                    <span className="truncate">{profile}</span>
                    <Icon name="open" className="ml-auto size-4 shrink-0" />
                  </button>
                }
              >
                <MenuItem
                  icon="new"
                  onSelect={() =>
                    setEditing(profile === "Your profile" ? "" : profile)
                  }
                >
                  Edit profile
                </MenuItem>
              </Menu>
            )}
          </div>
        </nav>
      </aside>
      {inSettings && (
        <aside
          data-keys
          className="flex min-w-0 flex-col border-r border-line p-3 max-lg:hidden"
        >
          <button
            type="button"
            data-row="back"
            onClick={back}
            className={`${navRow} text-[#a4a4a2] hover:bg-white/[0.035] hover:text-white`}
          >
            <Icon name="back" className="size-[1.0625rem] shrink-0" />
            Back to Findings
          </button>
          <nav aria-label="Settings" className="mt-3 flex flex-col gap-px">
            {settingsPages.map(settingsLink)}
          </nav>
        </aside>
      )}

      <div className="flex min-h-0 min-w-0 flex-1 flex-col lg:overflow-clip lg:rounded-[1.25rem] lg:border lg:border-line-strong lg:bg-card">
        {body}
        <p aria-live="polite" className="sr-only">
          {said}
        </p>
      </div>

      <nav
        aria-label="Console"
        className="sticky bottom-0 z-20 grid h-16 shrink-0 grid-cols-5 items-center border-t border-line bg-card lg:hidden"
      >
        {phoneTabs.map(({ path, label, icon: Glyph }) => {
          const on = view === path;
          return (
            <button
              key={path}
              type="button"
              aria-current={on ? "page" : undefined}
              onClick={() => visit(path)}
              className={`flex h-14 min-w-0 cursor-pointer flex-col items-center justify-center gap-1 rounded-full text-[max(0.75rem,12px)] focus-visible:-outline-offset-2 ${on ? "bg-[#262626] text-white" : "text-[#a4a4a2]"}`}
            >
              <Glyph className="size-[1.0625rem]" />
              {label}
            </button>
          );
        })}
      </nav>
      {editing !== undefined && (
        <Dialog
          title="Edit profile"
          confirm="Save changes"
          ready={!!editing.trim()}
          onConfirm={() => setProfile(editing.trim())}
          onClose={() => setEditing(undefined)}
        >
          <Field
            label="Full name"
            autoFocus
            value={editing}
            maxLength={100}
            onChange={(e) => setEditing(e.target.value)}
          />
        </Dialog>
      )}
      {/* in the empty part of the sidebar, where it covers nothing */}
      {toast && (
        <div className="absolute bottom-[3.75rem] left-3 z-20 w-[12rem] max-lg:hidden">
          {notice}
        </div>
      )}
      {toast && !paneOpen && (
        <div className="sticky bottom-16 z-20 border-t border-line bg-card px-4 py-2 lg:hidden">
          {notice}
        </div>
      )}
      {creating && creator && (
        <creator.NewProject
          taken={names}
          onClose={() => setCreating(false)}
          onCreate={(p) => {
            setProjects((all) => [...all, p]);
            setProjectsOpen(true);
            visit("findings", p.name);
            say("Project created");
          }}
        />
      )}
    </div>
  );
}
