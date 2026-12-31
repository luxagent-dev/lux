"use client";

import { Readout } from "../../web/uiarc/animated-counter/animated-counter";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { SeverityMark } from "../../web/severity-mark.tsx";
import { levelOf } from "./severity-level.ts";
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
import { Menu, MenuChoices, MenuItem, MenuLine } from "./console-menu.tsx";
import {
  Button,
  FixRow,
  Group,
  outcome,
  pending,
  RunRow,
  ListMark,
  stateOf,
  type ConsoleState,
  type Place,
} from "./console-parts.tsx";
import type { Prefs } from "./console-settings.tsx";
import { Icon, type IconName } from "./icons.tsx";
import { useOnScreen } from "./motion.tsx";

/* Not needed for the first look: runs and search come once the console is in view, the rest when it is opened. */
const details = () => import("./console-details.tsx");
const diffs = () => import("./console-diff.tsx");
const agentViews = () => import("./console-agents.tsx");
const settings = () => import("./console-settings.tsx");
const newProject = () => import("./console-project.tsx");
type Load<T extends () => Promise<unknown>> = Awaited<ReturnType<T>> | null;

const VIEWS: { id: string; name: string; icon: IconName }[] = [
  { id: "findings", name: "Findings", icon: "bug" },
  { id: "agents", name: "Agents", icon: "bolt" },
  { id: "reviews", name: "Reviews", icon: "pull" },
  { id: "runs", name: "Runs", icon: "clock" },
];
const TYPES = {
  name: "Severity",
  options: ["Critical", "High", "Medium", "Low"],
};
const RUN_FILTERS = [
  { name: "Show", options: ["Found bugs", "Did not finish"] },
];
const START = Object.fromEntries(
  FINDINGS.map((f) => [f.id, f.status]),
) as Record<string, FindingStatus>;
const FIXES = Object.fromEntries(
  FINDINGS.flatMap((f) => (f.fix ? [[f.id, f.fix.state]] : [])),
) as Record<string, FixState>;

const tool =
  "flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-[0.4375rem] text-[#9a9a9a] transition-colors hover:bg-white/[0.06] hover:text-white max-lg:size-10";
const navRow =
  "flex h-[2rem] w-full cursor-pointer items-center gap-[0.625rem] rounded-[0.4375rem] px-2 text-left transition-colors duration-100 focus-visible:-outline-offset-2";
const navLook = (on: boolean) =>
  on
    ? "bg-white/[0.07] text-white"
    : "text-[#a4a4a2] hover:bg-white/[0.035] hover:text-white";
const bar = "flex h-12 shrink-0 items-center gap-2 border-b border-line px-4";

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
  const [searching, setSearching] = useState(false);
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
  const opener = useRef<HTMLElement | null>(null);

  const remember = useCallback(() => {
    if (main.current) tops.current[place] = main.current.scrollTop;
    setSearching(false);
    opener.current = null;
  }, [place]);
  const go = useCallback(
    (to: Place) => {
      remember();
      if (to === place) return;
      moved.current = {};
      const [kind, item] = to.split("/");
      const within =
        kind === "runs"
          ? RUNS.find((r) => r.id === item)?.project
          : kind === "agents"
            ? AGENTS.find((a) => a.id === item)?.project
            : FINDINGS.find((f) => f.id === item)?.project;
      // a project stays open only for what is inside it, and behind the settings
      setTrail((t) => [
        ...t.slice(-30),
        {
          place: to,
          only: kind === "settings" || within === project ? project : null,
        },
      ]);
    },
    [place, project, remember],
  );
  const back = useCallback(() => {
    remember();
    const to =
      trail.length > 1
        ? trail[trail.length - 2]!
        : { place: view, only: project };
    moved.current = { row: id, top: tops.current[to.place] };
    setTrail((t) => (t.length > 1 ? t.slice(0, -1) : [to]));
  }, [id, project, remember, trail, view]);
  /** Another finding in the open pane, without a step to go back through. */
  const swap = (fid: string, keep: boolean) => {
    if (fid === id) return;
    moved.current = { keep };
    setTrail((t) => [
      ...t.slice(0, -1),
      { place: `findings/${fid}`, only: project },
    ]);
  };
  /** From the sidebar: a fresh start for that view, and focus stays on the sidebar. */
  const visit = (to: Place, only: string | null = null) => {
    remember();
    setPicked([]);
    setRunQuery("");
    setRunProject("");
    if (to !== place) moved.current = { keep: true };
    setTrail([{ place: to, only }]);
  };

  // Links elsewhere on the page can open a place in the console.
  useEffect(() => {
    const open = (to: Place, fromLink: boolean) => {
      setSearching(false);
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
  }, [place]);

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
    closed: status[f.id] === f.status ? f.closed : undefined,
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
  const list = project ? matching : matching.filter((f) => pending(f.status));

  const chosen = findings.find((f) => f.id === id);
  /** Beside the list there is always one open: the chosen one, or the first. */
  const shown = chosen ?? list[0];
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
    if (view !== "findings" || shown?.id !== fid || project) return;
    const at = list.findIndex((f) => f.id === fid);
    const rest = [...list.slice(at + 1), ...list.slice(0, Math.max(at, 0))];
    moved.current = {};
    setTrail(
      (rest.length
        ? ["findings", `findings/${rest[0]!.id}`]
        : ["findings"]
      ).map((p) => ({ place: p, only: project })),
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
    move: (fid, to) => {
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
  const viewName = VIEWS.find((v) => v.id === view)?.name ?? "";
  const crumb =
    view === "reviews"
      ? chosen?.fix?.pr
      : (run?.pr ?? run?.title ?? AGENTS.find((a) => a.id === id)?.name);

  const search = () => {
    opener.current = document.activeElement as HTMLElement;
    setSearching(true);
  };
  const close = () => {
    setSearching(false);
    opener.current?.focus({ preventScroll: true });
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
    if (e.key === "Escape") {
      if (searching) close();
      else if (trail.length > 1 || (id && (view !== "findings" || !isWide())))
        back();
      else if (shown)
        frame.current
          ?.querySelector<HTMLElement>(`[data-inbox] [data-row="${shown.id}"]`)
          ?.focus({ preventScroll: true });
      return;
    }
    if (searching || (e.key !== "ArrowDown" && e.key !== "ArrowUp")) return;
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
    if (inbox && next.dataset.row) swap(next.dataset.row, true);
  };

  const toggle = (option: string) =>
    setPicked((p) =>
      p.includes(option) ? p.filter((x) => x !== option) : [...p, option],
    );
  const filter = (groups: FilterGroup[]) => (
    <Filter groups={groups} picked={picked} onPick={toggle} />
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
  if (inSettings)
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
      <div className="min-h-0 flex-1 lg:grid lg:grid-cols-[minmax(22.5em,1fr)_minmax(0,2fr)]">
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
              project ? [TYPES] : [TYPES, { name: "Project", options: names }],
            )}
          </div>
          <Chips picked={picked} onRemove={toggle} />
          <ul
            data-inbox
            data-keys
            className="console-main min-h-0 flex-1 lg:overflow-y-auto"
          >
            {list.map((f) => {
              const on = shown?.id === f.id;
              return (
                <li key={f.id}>
                  <button
                    type="button"
                    data-row={f.id}
                    aria-current={on ? "true" : undefined}
                    onClick={(e) => pick(e, f.id)}
                    className={`grid w-full cursor-pointer grid-cols-[minmax(0,1fr)_auto] gap-x-2 gap-y-1 border-b border-white/[0.05] py-3 pl-6 pr-4 text-left transition-colors duration-100 focus-visible:-outline-offset-2 ${
                      on ? "lg:bg-white/[0.07]" : "hover:bg-white/[0.035]"
                    }`}
                  >
                    <span
                      className={`leading-5 ${on ? "lg:text-white" : ""} text-[#ededeb]`}
                    >
                      {f.title}
                    </span>
                    <ListMark
                      status={f.status}
                      checking={waiting.includes(f.id)}
                    />
                    <span className="flex min-w-0 items-center gap-2 text-[max(0.75rem,12px)] leading-4 text-[#858585]">
                      <SeverityMark level={levelOf(f.severity)} />
                      <span className="truncate">{f.page}</span>
                    </span>
                    <span className="text-right text-[max(0.75rem,12px)] leading-4 tabular-nums text-[#858585]">
                      {f.age}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
          {!list.length && (
            <div className={open.length ? "" : "lg:hidden"}>{nothing}</div>
          )}
        </div>
        <div
          className={`flex min-h-0 min-w-0 flex-col ${id ? "" : "max-lg:hidden"}`}
        >
          {shown && (
            <div className={`${bar} lg:pl-7`}>
              <span className={trail.length > 1 ? "" : "lg:hidden"}>
                {backButton}
              </span>
              <p className="flex items-center gap-[0.4375rem] whitespace-nowrap text-[#858585]">
                {shown.project}
                <Icon
                  name="chevron"
                  className="size-[0.8125rem] text-[#5e5e5e]"
                />
                <span className="font-medium text-[#ededeb]">{shown.page}</span>
              </p>
              {at >= 0 && (
                <div className="ml-auto flex items-center max-lg:hidden">
                  <span className="mr-2 whitespace-nowrap tabular-nums text-[#858585]">
                    <Readout value={at + 1} /> of{" "}
                    <Readout value={list.length} />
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
            ) : (
              !open.length && nothing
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
      className="anchor relative isolate overflow-clip rounded-[1.25rem] border border-line-strong bg-card font-ui text-[max(0.9375rem,13px)] text-[#c4c4c2] lg:grid lg:h-[47.25rem] lg:grid-cols-[13.5rem_minmax(0,1fr)] lg:grid-rows-[minmax(0,1fr)]"
    >
      <aside
        className={`relative flex min-w-0 flex-col border-line max-lg:border-b lg:border-r lg:p-3 ${inSettings ? "lg:hidden" : ""}`}
      >
        <div className="flex h-10 items-center max-lg:h-14 max-lg:px-3">
          <Menu
            label={workspace}
            align="start"
            className="min-w-[13.5rem]"
            trigger={
              <button
                type="button"
                className="mr-auto flex h-8 cursor-pointer items-center gap-2 rounded-[0.4375rem] px-[0.4375rem] font-medium text-[#ededeb] transition-colors hover:bg-white/[0.05] data-[state=open]:bg-white/[0.05] max-lg:h-10"
              >
                <span
                  className="flex size-5 items-center justify-center rounded-[0.3125rem] bg-cream text-[max(0.8125rem,12px)] font-[650] text-[#141414]"
                  aria-hidden="true"
                >
                  {workspace[0]}
                </span>
                {workspace}
                <Icon name="open" className="size-[0.875rem] text-[#8a8a8a]" />
              </button>
            }
          >
            <MenuItem
              icon="settings"
              onSelect={() => go("settings")}
              className="lg:hidden"
            >
              Settings
            </MenuItem>
            <MenuItem icon="add" onSelect={startProject}>
              Add project
            </MenuItem>
            <MenuItem icon="recheck" onSelect={reset}>
              Refresh
            </MenuItem>
            <div className="max-lg:hidden">
              <MenuLine />
              <dl className="grid grid-cols-[1fr_auto] gap-y-1 px-2 py-1 text-[#8a8a8a]">
                <dt>Move and open</dt>
                <dd>↑ ↓ Enter</dd>
                <dt>Go back</dt>
                <dd>Esc</dd>
                <dt>Search</dt>
                <dd>⌘ K</dd>
              </dl>
            </div>
          </Menu>
          <button
            type="button"
            aria-label="Search"
            data-tip="Search ⌘K"
            onClick={search}
            className={`relative ${tool}`}
          >
            <Icon name="search" className="size-[1.0625rem]" />
          </button>
          <Menu
            label="Run an agent"
            align="start"
            keepFocus={false}
            trigger={
              <button
                type="button"
                aria-label="Run an agent"
                data-tip="Run an agent"
                className={`relative ${tool}`}
              >
                <Icon name="new" className="size-[1.0625rem]" />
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
        </div>
        <nav
          data-keys
          aria-label="Console"
          className="flex max-lg:gap-1 max-lg:px-3 max-lg:pb-2 lg:mt-3 lg:grow lg:flex-col lg:gap-px"
        >
          {VIEWS.map((v) => {
            const on = view === v.id && !project;
            return (
              <button
                key={v.id}
                type="button"
                data-row={v.id}
                aria-current={on ? "page" : undefined}
                onClick={() => visit(v.id)}
                className={`${navRow} max-lg:h-10 max-lg:flex-1 max-lg:justify-center max-lg:gap-1.5 ${navLook(on)}`}
              >
                <Icon
                  name={v.icon}
                  className="size-[1.0625rem] shrink-0 max-sm:hidden"
                />
                {v.name}
                {v.id === "findings" && (
                  <span className="tabular-nums text-[#858585] lg:ml-auto">
                    {open.length || ""}
                  </span>
                )}
              </button>
            );
          })}
          <div className="pt-3 max-lg:hidden">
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
                aria-label="Add project"
                data-tip="Add project"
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
                  {p}
                </button>
              ))}
          </div>
          <div className="mt-auto flex flex-col gap-px pt-3 max-lg:hidden">
            <button
              type="button"
              data-row="settings"
              onClick={() => go("settings")}
              className={`${navRow} text-[#858585] hover:bg-white/[0.035] hover:text-white`}
            >
              <Icon name="settings" className="size-[1.0625rem] shrink-0" />
              Settings
            </button>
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
            Back
          </button>
          <nav aria-label="Settings" className="mt-3 flex flex-col gap-px">
            {settingsPages.map(settingsLink)}
          </nav>
        </aside>
      )}

      <div className="flex min-h-0 min-w-0 flex-col">
        {body}
        <p aria-live="polite" className="sr-only">
          {said}
        </p>
      </div>

      {/* in the empty part of the sidebar, where it covers nothing */}
      {toast && (
        <div className="absolute bottom-[3.75rem] left-3 z-20 w-[12rem] max-lg:hidden">
          {notice}
        </div>
      )}
      {toast && !paneOpen && (
        <div className="sticky bottom-0 z-20 border-t border-line bg-card px-4 py-2 lg:hidden">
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
      {searching && inner && <inner.Palette app={app} onClose={close} />}
    </div>
  );
}
