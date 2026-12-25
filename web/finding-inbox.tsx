import { onPageReturn, pageAttended } from "./attention.ts";
import { FindingDateFields } from "./finding-date-fields.tsx";
import { useTypingDelay } from "./typing-delay.ts";
import {
  datePeriodLabels,
  findingDateInputSchema,
  type FindingDates,
} from "../src/finding-dates.ts";
import { SnoozeField } from "./finding-snooze.tsx";
import { FindingViews } from "./finding-views.tsx";
import {
  findingViewHash,
  findingViewLocation,
  findingViewQuerySchema,
  type FindingViewQuery,
} from "../src/finding-view-inputs.ts";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  lazy,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { Button, LinkButton } from "./arc/button.tsx";
import { SearchField } from "./arc/field.tsx";
import { EmptyState } from "./arc/empty-state.tsx";
import { Select } from "./arc/select.tsx";
import { Checkbox } from "@cloudflare/kumo/components/checkbox";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Menu } from "./arc/menu.tsx";
import { Pagination } from "@cloudflare/kumo/components/pagination";
import {
  DownloadIcon,
  FilterIcon,
  NotificationsIcon,
  SelectIcon,
  SortIcon,
  UpDownIcon,
  CheckIcon,
  SearchIcon,
  SettingsIcon,
  CloseIcon as RemoveIcon,
  BugIcon,
  WarningIcon,
} from "./icons.tsx";
import { FindingList, orderedFindings } from "./finding-list.tsx";
import { savedFindingView, saveFindingView } from "./finding-view-memory.ts";
import { LockedFeature } from "./locked-feature.tsx";
import { FindingRowsPlaceholder } from "./finding-list-placeholder.tsx";
import { ControlTooltip, DialogFrame, FilterTabs } from "./ui.tsx";
import { DeferredContent } from "./deferred.tsx";
const FindingQueueSettingsDialog = lazy(() =>
  import("./finding-queue-settings.tsx").then((m) => ({
    default: m.FindingQueueSettingsDialog,
  })),
);
import type {
  FindingQueue,
  FindingQueueItem,
  FindingWorkspace,
  RequestFn,
} from "./model.ts";

type Filters = FindingDates & {
  state: string;
  priority: string;
  severity: string;
  assignee: string;
  tag: string;
  actionableOnly: boolean;
  unreadOnly: boolean;
};
const noFilters: Filters = {
  createdPeriod: "all",
  timeZone: "UTC",
  state: "",
  priority: "",
  severity: "",
  assignee: "",
  tag: "",
  actionableOnly: false,
  unreadOnly: false,
};
type Changes = {
  state?: string;
  priority?: string;
  assigneeId?: string | null;
  snoozedUntil?: string | null;
};
type Panel =
  | { kind: "filters"; draft: Filters; project: string }
  | { kind: "notifications" }
  | {
      kind: "manage" | "assign" | "priority";
      ids: string[];
      draft: Changes;
      base?: Changes;
    };
// Idle -> submit (1–50 selected records) -> running -> settled. A failed subset
// remains selected with its draft; explicit retry submits only that subset.
// Unmount stops subsequent writes; an in-flight request may still commit.
type Mutation =
  | { state: "idle" }
  | { state: "running" }
  | { state: "settled"; message: string; failed: number };
type Notification = {
  id: string;
  workspaceOwner: string;
  findingId: string;
  title: string;
  kind: string;
  readAt?: string;
};
// "all" has no tab; saved views and links can still open it.
type Status = "needs_review" | "mine" | "reviewed" | "snoozed" | "all";
const feedStatus = (status: Status) =>
  status === "mine"
    ? "needs_review"
    : status === "all" || status === "snoozed"
      ? undefined
      : status;
// The list and its CSV export read the same filters.
function listQuery(
  search: string,
  projectId: string,
  filters: Filters,
  sort: FindingViewQuery["sort"],
  status: Status,
  workspaceOwner: string,
) {
  return {
    sort,
    createdPeriod: filters.createdPeriod,
    createdFrom: filters.createdFrom,
    createdTo: filters.createdTo,
    timeZone: filters.timeZone,
    search: search.trim().slice(0, 200),
    projectId: projectId || undefined,
    state: filters.state || undefined,
    priority: filters.priority || undefined,
    severity: filters.severity || undefined,
    assigneeId:
      filters.assignee === "unassigned" ? "" : filters.assignee || undefined,
    tag: filters.tag || undefined,
    actionableOnly: filters.actionableOnly,
    unreadOnly: filters.unreadOnly,
    feedStatus: feedStatus(status),
    assignedToMe: status === "mine",
    snooze:
      status === "all" ? "all" : status === "snoozed" ? "snoozed" : "active",
    includeClosed: status === "all",
    workspaceOwner,
  };
}

const sortLabels: Record<FindingViewQuery["sort"], string> = {
  default: "Default order",
  newest: "Newest first",
  oldest: "Oldest first",
  severity: "Highest severity",
  priority: "Highest priority",
};
// How long a row reached with the arrow keys rests before it opens, so passing
// over findings does not mark them read.
const ARROW_OPEN_MS = 200;

// The usual order puts unread findings first, so a refresh would move the row
// that was just opened. Beside an open finding rows keep their place; findings
// that are new to the list come first.
function keepOrder(next: FindingQueueItem[], shown: FindingQueueItem[]) {
  const place = new Map(shown.map((item, index) => [item.id, index]));
  return next.toSorted(
    (a, b) => (place.get(a.id) ?? -1) - (place.get(b.id) ?? -1),
  );
}

/** What the list shows, for the page beside it. */
export type FindingListState = {
  /** The first finding, kept while it stays in the list. */
  id?: string;
  /** Changes whenever that finding does. */
  version?: string;
  /** The workspace has no findings yet: only its setup is shown. */
  alone?: boolean;
  /** Loaded, or failed, with nothing to open. */
  empty?: boolean;
};
/** The open finding beside the list, on wide screens. */
export type FindingListPane = {
  openId?: string;
  /** False while openId is only the first of the list. */
  opened: boolean;
  onList: (list: FindingListState) => void;
  openWithFocus: () => void;
};

const roleLabel: Record<FindingWorkspace["role"], string> = {
  owner: "Owner",
  admin: "Admin",
  member: "Member",
};

function WorkspaceMark({ name }: { name: string }) {
  return (
    <span className="finding-workspace-mark" aria-hidden="true">
      {name.trim().charAt(0).toUpperCase()}
    </span>
  );
}

export function FindingInbox({
  request,
  search,
  setSearch,
  projectId,
  setProjectId,
  empty,
  hasFindings,
  changes: savedChanges = 0,
  pane,
  companyName,
  readOnly = false,
}: {
  /** The open company workspace, or nothing in a personal one. */
  companyName?: string;
  request: RequestFn;
  search: string;
  setSearch: (v: string) => void;
  projectId: string;
  setProjectId: (v: string) => void;
  empty: ReactNode;
  hasFindings: boolean;
  /** Grows when the finding beside the list was changed. */
  changes?: number;
  pane?: FindingListPane;
  /** The person's role may read findings but not change them. */
  readOnly?: boolean;
}) {
  const [workspaces, setWorkspaces] = useState<FindingWorkspace[]>([]);
  const [workspaceOwner, setWorkspaceOwner] = useState("");
  const [members, setMembers] = useState<
    { userId: string; email: string; role: string }[]
  >([]);
  const [queue, setQueue] = useState<FindingQueue>();
  const [filters, setFilters] = useState<Filters>(() => ({
    ...noFilters,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  }));
  const [sort, setSort] = useState<FindingViewQuery["sort"]>("default");
  const [status, setStatus] = useState<Status>("needs_review");
  const [exporting, setExporting] = useState(false);
  const [panel, setPanel] = useState<Panel | null>(null),
    [settings, setSettings] = useState(false);
  const [selecting, setSelecting] = useState(false),
    [selected, setSelected] = useState<string[]>([]);
  const [mutation, setMutation] = useState<Mutation>({ state: "idle" });
  const [error, setError] = useState(""),
    [loading, setLoading] = useState(false),
    [revision, setRevision] = useState(0),
    [page, setPage] = useState(1);
  const [shareSlot, setShareSlot] = useState<HTMLElement | null>(null);
  const list = useRef<HTMLDivElement | null>(null);
  // Kept from before a reload, until the list it belongs to is on screen.
  const restore = useRef<{ page: number; top: number } | undefined>(undefined);
  const shownHash = useRef("");
  const address = useRef(savedFindingView()?.address);
  const shownQuery = useRef("");
  const split = !!pane;
  const [notifications, setNotifications] = useState<Notification[]>([]);
  const sequence = useRef(0),
    alive = useRef(true),
    panelTrigger = useRef<HTMLElement | null>(null);
  const inbox = useRef<HTMLElement | null>(null);
  const busy = mutation.state === "running";
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      sequence.current++;
    };
  }, []);
  const refresh = () => setRevision((v) => v + 1);
  const workspaceLabel = (workspace: FindingWorkspace) =>
    workspace.current ? companyName || "Personal workspace" : workspace.name;
  const linkWorkspace = useRef("");
  const [locationReady, setLocationReady] = useState(false);
  const [locationError, setLocationError] = useState("");
  const applyView = (query: FindingViewQuery) => {
    setSort(query.sort);
    setSearch(query.search);
    setProjectId(query.projectId || "");
    setFilters({
      createdPeriod: query.createdPeriod,
      createdFrom: query.createdFrom,
      createdTo: query.createdTo,
      timeZone: query.timeZone,
      state: query.state || "",
      priority: query.priority || "",
      severity: query.severity || "",
      assignee: query.assigneeId === "" ? "unassigned" : query.assigneeId || "",
      tag: query.tag || "",
      actionableOnly: query.actionableOnly,
      unreadOnly: query.unreadOnly,
    });
    setStatus(
      query.snooze === "snoozed"
        ? "snoozed"
        : query.assignedToMe && query.feedStatus === "needs_review"
          ? "mine"
          : query.feedStatus ||
            (query.snooze === "active" ? "needs_review" : "all"),
    );
    setPage(1);
    setSelected([]);
  };
  useEffect(() => {
    const read = (event?: HashChangeEvent) => {
      try {
        setLocationError("");
        const saved = savedFindingView();
        const hash = window.location.hash.startsWith("#finding/")
          ? saved?.hash || ""
          : window.location.hash;
        // Back to the list that is already on screen.
        if (hash && hash === shownHash.current) return;
        // Beside a finding that opens over the list, the list stays as it is.
        if (shownHash.current && window.location.hash.startsWith("#finding/"))
          return;
        // Back from a finding, after the filters beside it changed: the list
        // keeps them, and its older address catches up.
        if (
          shownHash.current &&
          hash === address.current &&
          event?.oldURL.includes("#finding/")
        ) {
          address.current = shownHash.current;
          const url = new URL(window.location.href);
          url.hash = shownHash.current;
          window.history.replaceState(null, "", url);
          return;
        }
        if (!window.location.hash.startsWith("#finding/"))
          address.current = window.location.hash;
        const view = findingViewLocation(hash);
        if (view) {
          if (saved?.hash === hash) restore.current = saved;
          linkWorkspace.current = view.workspaceOwner || "";
          if (view.workspaceOwner) setWorkspaceOwner(view.workspaceOwner);
          applyView(view.query);
          if (restore.current) setPage(restore.current.page);
        }
      } catch (cause) {
        setLocationError(
          cause instanceof Error ? cause.message : "Could not open this view.",
        );
      }
      setLocationReady(true);
    };
    read();
    window.addEventListener("hashchange", read);
    return () => window.removeEventListener("hashchange", read);
    // External navigation supplies a complete filter snapshot.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const viewQuery = findingViewQuerySchema.parse({
    sort,
    createdPeriod: filters.createdPeriod,
    createdFrom: filters.createdFrom,
    createdTo: filters.createdTo,
    timeZone: filters.timeZone,
    search: search.trim().slice(0, 200),
    projectId: projectId || undefined,
    state: filters.state || undefined,
    priority: filters.priority || undefined,
    severity: filters.severity || undefined,
    assigneeId:
      filters.assignee === "unassigned" ? "" : filters.assignee || undefined,
    tag: filters.tag || undefined,
    actionableOnly: filters.actionableOnly,
    unreadOnly: filters.unreadOnly,
    feedStatus: feedStatus(status),
    assignedToMe: status === "mine",
    snooze:
      status === "all" ? "all" : status === "snoozed" ? "snoozed" : "active",
  });
  const viewHash = workspaceOwner
    ? findingViewHash(viewQuery, workspaceOwner)
    : "";
  useEffect(() => {
    if (!locationReady || locationError || !viewHash || !workspaceOwner) return;
    shownHash.current = viewHash;
    // An open finding keeps its own address.
    if (window.location.hash.startsWith("#finding/")) return;
    address.current = viewHash;
    const url = new URL(window.location.href);
    url.hash = viewHash;
    window.history.replaceState(null, "", url);
  }, [locationReady, locationError, viewHash, workspaceOwner]);
  // Remember the list for a reload or a return from a finding.
  useEffect(() => {
    if (!viewHash || !queue) return;
    const scroller = split ? list.current : null;
    let top = scroller ? scroller.scrollTop : window.scrollY;
    const save = () => {
      saveFindingView({
        hash: viewHash,
        page,
        top,
        address: address.current,
      });
    };
    const scrolled = () => {
      top = scroller ? scroller.scrollTop : window.scrollY;
    };
    const waiting = restore.current;
    if (waiting) {
      restore.current = undefined;
      top = waiting.top;
      requestAnimationFrame(() =>
        (scroller || window).scrollTo({ top: waiting.top }),
      );
    }
    save();
    const target = scroller || window;
    target.addEventListener("scroll", scrolled, { passive: true });
    window.addEventListener("pagehide", save);
    return () => {
      target.removeEventListener("scroll", scrolled);
      window.removeEventListener("pagehide", save);
      // Leaving Findings has already forgotten the list; keep it that way.
      if (/^#findings?[/?]/.test(window.location.hash)) save();
    };
  }, [viewHash, page, queue, split]);
  const loadWorkspaces = useCallback(async () => {
    const values = await request<FindingWorkspace[]>(
      "/api/findings/workspaces",
    ).catch((cause) => {
      if (alive.current)
        setError(
          cause instanceof Error ? cause.message : "Cannot load workspaces.",
        );
      return null;
    });
    if (!values) return;
    if (!alive.current) return;
    setWorkspaces(values);
    setWorkspaceOwner((current) =>
      linkWorkspace.current || values.some((w) => w.owner === current)
        ? linkWorkspace.current || current
        : (
            values.find(
              (w) => w.owner === localStorage.getItem("lux-finding-workspace"),
            ) ||
            values.find((w) => w.current) ||
            values[0]
          )?.owner || "",
    );
  }, [request]);
  useEffect(() => {
    void loadWorkspaces().catch((cause) => {
      if (alive.current)
        setError(
          cause instanceof Error ? cause.message : "Cannot load workspaces.",
        );
    });
    const update = () => void loadWorkspaces();
    window.addEventListener("lux:finding-workspace", update);
    return () => window.removeEventListener("lux:finding-workspace", update);
  }, [loadWorkspaces]);
  useEffect(() => {
    if (!workspaceOwner) return;
    let current = true;
    localStorage.setItem("lux-finding-workspace", workspaceOwner);
    void request<{ members: typeof members }>(
      `/api/findings/team?workspaceOwner=${encodeURIComponent(workspaceOwner)}`,
    )
      .then((v) => {
        if (current) setMembers(v.members);
      })
      .catch(() => {
        if (current) setMembers([]);
      });
    return () => {
      current = false;
    };
  }, [request, workspaceOwner]);
  const typingDelay = useTypingDelay(search, 150);
  useEffect(() => {
    if (!workspaceOwner || !locationReady || locationError) return;
    const attempt = ++sequence.current;
    const timer = window.setTimeout(() => {
      setLoading(true);
      setError("");
      const query = {
        ...listQuery(search, projectId, filters, sort, status, workspaceOwner),
        page,
        pageSize: 50,
      };
      const asked = JSON.stringify(query);
      void request<FindingQueue>("/api/findings/search", "POST", query)
        .then((value) => {
          if (attempt !== sequence.current) return;
          const same = shownQuery.current === asked;
          shownQuery.current = asked;
          setQueue((shown) =>
            same && shown && split
              ? { ...value, items: keepOrder(value.items, shown.items) }
              : value,
          );
        })
        .catch((cause) => {
          if (attempt === sequence.current)
            setError(
              cause instanceof Error ? cause.message : "Cannot load findings.",
            );
        })
        .finally(() => {
          if (attempt === sequence.current) setLoading(false);
        });
    }, typingDelay());
    return () => {
      sequence.current++;
      window.clearTimeout(timer);
    };
  }, [
    typingDelay,
    request,
    search,
    projectId,
    filters,
    sort,
    status,
    workspaceOwner,
    locationReady,
    locationError,
    page,
    revision,
    savedChanges,
    split,
  ]);
  const searched = useRef({ search, projectId });
  useEffect(() => {
    if (
      searched.current.search === search &&
      searched.current.projectId === projectId
    )
      return;
    searched.current = { search, projectId };
    // A restored list arrives with its own page.
    if (restore.current) return;
    setPage(1);
    setSelected([]);
  }, [search, projectId]);
  const loadNotifications = useCallback(async () => {
    const values = await request<Notification[]>("/api/findings/notifications");
    if (alive.current) setNotifications(values);
  }, [request]);
  useEffect(() => {
    void loadNotifications().catch(() => undefined);
    const update = () => {
      setRevision((v) => v + 1);
      void loadNotifications().catch(() => undefined);
    };
    const timer = window.setInterval(() => {
      if (pageAttended()) update();
    }, 30000);
    const stopReturn = onPageReturn(update);
    return () => {
      window.clearInterval(timer);
      stopReturn();
    };
  }, [loadNotifications]);
  const open = (next: Panel, event: { currentTarget: HTMLElement }) => {
    if (busy) return;
    panelTrigger.current = event.currentTarget;
    setPanel(next);
    setMutation({ state: "idle" });
  };
  const closePanel = () => {
    setPanel(null);
    requestAnimationFrame(() => {
      if (panelTrigger.current?.isConnected) panelTrigger.current.focus();
      else
        inbox.current
          ?.querySelector<HTMLInputElement>('input[type="search"]')
          ?.focus();
    });
  };
  const close = () => {
    if (!busy) closePanel();
  };
  const changeFilters = (next: Filters) => {
    setFilters(next);
    setPage(1);
    setSelected([]);
  };
  const clear = () => {
    setSearch("");
    setProjectId("");
    changeFilters({ ...noFilters, timeZone: filters.timeZone });
  };
  const selectedWorkspace = workspaces.find((w) => w.owner === workspaceOwner);
  const projectName =
    queue?.projects?.find((p) => p.id === projectId)?.name || "Project";
  const unread = notifications.filter((n) => !n.readAt).length;
  const changeWorkspace = (owner: string) => {
    if (!owner || owner === workspaceOwner) return;
    setQueue(undefined);
    setSelected([]);
    setSelecting(false);
    setMembers([]);
    clear();
    linkWorkspace.current = "";
    setWorkspaceOwner(owner);
    setPage(1);
  };
  const assignees: Record<string, string> = {
    unassigned: "Unassigned",
    ...Object.fromEntries(
      members.map((m) => [
        m.userId,
        m.role === "owner" ? "Workspace owner" : m.email || m.userId,
      ]),
    ),
  };
  const active = Object.entries(filters).filter(
    ([key, v]) =>
      !["createdPeriod", "createdFrom", "createdTo", "timeZone"].includes(
        key,
      ) && !!v,
  ) as [keyof Filters, string | boolean][];
  const hasDate = filters.createdPeriod !== "all";
  const filterCount = active.length + Number(hasDate) + Number(!!projectId);
  const hasFilters = !!(search || projectId || active.length || hasDate);
  const items = queue?.items || [];
  const ordered = orderedFindings(items, queue?.workflow || []);
  const kept = useRef<string | undefined>(undefined);
  const first =
    ordered.find((item) => item.id === kept.current) ||
    // Closed groups start folded, so an open finding comes first.
    ordered[0];
  kept.current = first?.id;
  const alone =
    !!queue &&
    !items.length &&
    !hasFilters &&
    status === "needs_review" &&
    !hasFindings &&
    !!workspaces.find((w) => w.owner === workspaceOwner)?.current;
  const nothing = !items.length && (!!queue || !!error || !!locationError);
  const onList = pane?.onList;
  const firstId = first?.id;
  const firstVersion = first && JSON.stringify(first);
  useEffect(() => {
    onList?.({ id: firstId, version: firstVersion, alone, empty: nothing });
  }, [onList, firstId, firstVersion, alone, nothing]);
  useEffect(() => () => onList?.({}), [onList]);
  // The open finding is read as soon as it opens; the next load confirms it.
  const openedId = pane?.opened ? pane.openId : undefined;
  const seen = useRef(new Set<string>());
  if (openedId) seen.current.add(openedId);
  // Opening another finding beside the list replaces the open one, so Back
  // returns to the list and not through every finding.
  const openRow = (id: string, focus = false) => {
    if (!pane || (pane.opened && pane.openId === id)) {
      if (!focus) return;
      const title = document.querySelector<HTMLElement>(
        ".finding-page [data-finding-title]",
      );
      // Still loading: its title takes the focus once it is there.
      if (title) title.focus();
      else pane?.openWithFocus();
      return;
    }
    if (focus) pane.openWithFocus();
    if (pane.opened) window.location.replace(`#finding/${id}`);
    else window.location.hash = `finding/${id}`;
  };
  const arrowOpen = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(arrowOpen.current), []);
  const moveBetweenRows = (event: KeyboardEvent<HTMLElement>) => {
    if (
      !["ArrowDown", "ArrowUp"].includes(event.key) ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      !(event.target as Element).matches(".finding-list-title a")
    )
      return;
    const rows = [
      ...event.currentTarget.querySelectorAll<HTMLElement>(
        ".finding-list-title a",
      ),
    ].filter((row) => !row.closest("details:not([open])"));
    const next =
      rows[
        rows.indexOf(event.target as HTMLElement) +
          (event.key === "ArrowDown" ? 1 : -1)
      ];
    event.preventDefault();
    if (!next) return;
    next.focus({ preventScroll: true });
    next.closest("li")?.scrollIntoView({ block: "nearest" });
    window.clearTimeout(arrowOpen.current);
    const id =
      next.closest<HTMLElement>("[data-finding-id]")?.dataset.findingId;
    if (pane && id)
      arrowOpen.current = window.setTimeout(() => {
        if (document.activeElement === next) openRow(id);
      }, ARROW_OPEN_MS);
  };
  const workflow = Object.fromEntries(
    (queue?.workflow || []).map((s) => [s.key, s.name]),
  );
  const filterLabel = (key: keyof Filters, value: string | boolean) =>
    key === "state"
      ? workflow[String(value)] || String(value)
      : key === "assignee"
        ? assignees[String(value)] || String(value)
        : key === "unreadOnly"
          ? "Unread"
          : key === "actionableOnly"
            ? "Has a suggested fix"
            : key === "tag"
              ? String(value)
              : String(value)[0]!.toUpperCase() + String(value).slice(1);
  const beginManage = (
    ids: string[],
    kind: "manage" | "assign" | "priority",
    event: { currentTarget: HTMLElement },
  ) => {
    const finding = queue?.items.find((f) => f.id === ids[0]);
    const draft: Changes =
      kind === "manage"
        ? {
            priority: finding?.priority || "normal",
            state: finding?.queueState || "triage",
            assigneeId: finding?.assigneeId || null,
            snoozedUntil: finding?.snoozedUntil || null,
          }
        : {};
    open({ kind, ids: [...ids], draft, base: { ...draft } }, event);
  };
  const changes: Changes =
    panel && "ids" in panel
      ? Object.fromEntries(
          Object.entries(panel.draft).filter(
            ([key, value]) => value !== panel.base?.[key as keyof Changes],
          ),
        )
      : {};
  const perform = async (ids: string[], change: Changes | "read") => {
    if (busy || !ids.length || ids.length > 50) return;
    setMutation({ state: "running" });
    setError("");
    const failed: string[] = [];
    let completed = 0,
      reason = "";
    for (const id of ids) {
      if (!alive.current) return;
      try {
        await request(
          `/api/findings/${id}/${change === "read" ? "read" : "queue"}`,
          "PUT",
          change === "read" ? {} : change,
        );
        completed++;
      } catch (cause) {
        failed.push(id);
        reason = cause instanceof Error ? cause.message : "Please try again.";
      }
    }
    if (!alive.current) return;
    const message = failed.length
      ? `${completed} updated. ${failed.length} could not be updated. ${reason}`
      : `${completed} ${completed === 1 ? "finding" : "findings"} updated.`;
    setMutation({ state: "settled", message, failed: failed.length });
    setSelected(failed);
    refresh();
    if (failed.length)
      setPanel((current) =>
        current && "ids" in current ? { ...current, ids: failed } : current,
      );
    else closePanel();
    void loadNotifications().catch(() => undefined);
  };
  // Fix checks bill the reader's own account, so this is offered only there.
  const markFixed = async (item: FindingQueueItem) => {
    if (busy) return;
    setMutation({ state: "running" });
    setError("");
    try {
      await request(`/api/findings/${item.id}/fix-request`, "POST", {});
      setMutation({
        state: "settled",
        message: "Marked fixed. Lux checks it after the next deploy.",
        failed: 0,
      });
    } catch (cause) {
      setMutation({
        state: "settled",
        message:
          cause instanceof Error ? cause.message : "Could not mark it fixed.",
        failed: 1,
      });
    }
    refresh();
  };
  const openNotification = async (item: Notification) => {
    try {
      if (!item.readAt && !readOnly)
        await request("/api/findings/notifications/read", "POST", {
          ids: [item.id],
          workspaceOwner: item.workspaceOwner,
        });
      window.location.hash = `finding/${item.findingId}`;
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Cannot open notification.",
      );
    }
  };
  const exportCsv = async () => {
    if (!workspaceOwner) return;
    setExporting(true);
    setError("");
    try {
      const csv = await request<string>(
        "/api/findings/export",
        "POST",
        listQuery(search, projectId, filters, sort, status, workspaceOwner),
      );
      const url = URL.createObjectURL(
        new Blob([csv], { type: "text/csv;charset=utf-8" }),
      );
      const link = document.createElement("a");
      link.href = url;
      link.download = `lux-findings-${new Date().toISOString().slice(0, 10)}.csv`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not export findings.",
      );
    } finally {
      setExporting(false);
    }
  };
  return (
    <section
      ref={inbox}
      className="finding-inbox"
      aria-label="Findings"
      data-inbox-ready={queue ? true : undefined}
    >
      {locationError ? (
        <div className="inbox-feedback" role="alert">
          <p>{locationError}</p>
          <Button
            onClick={() => {
              setLocationError("");
              clear();
              setStatus("needs_review");
            }}
          >
            Reset view
          </Button>
        </div>
      ) : null}
      <header className="page-top">
        <div className="finding-inbox-title">
          <h1>Findings</h1>
          {selectedWorkspace ? (
            <>
              <Menu>
                <ControlTooltip
                  label={`Workspace: ${workspaceLabel(selectedWorkspace)}`}
                  portal
                  placement="below"
                >
                  <Menu.Trigger
                    render={
                      <Button
                        variant="ghost"
                        className="finding-workspace-trigger"
                        aria-label={workspaceLabel(selectedWorkspace)}
                        disabled={busy}
                      >
                        <span className="finding-workspace-name">
                          {workspaceLabel(selectedWorkspace)}
                        </span>
                        <UpDownIcon size={14} />
                      </Button>
                    }
                  />
                </ControlTooltip>
                <Menu.Content align="start" className="finding-workspace-menu">
                  <Menu.RadioGroup
                    value={workspaceOwner}
                    onValueChange={(value) =>
                      changeWorkspace(String(value || ""))
                    }
                  >
                    {workspaces.map((w) => (
                      <Menu.RadioItem
                        key={w.owner}
                        value={w.owner}
                        icon={<WorkspaceMark name={workspaceLabel(w)} />}
                      >
                        <span className="finding-workspace-name">
                          {workspaceLabel(w)}
                        </span>
                        <span className="finding-workspace-role">
                          {roleLabel[w.role]}
                        </span>
                      </Menu.RadioItem>
                    ))}
                  </Menu.RadioGroup>
                  <Menu.Separator />
                  <Menu.Item
                    icon={<SettingsIcon />}
                    onClick={() => setSettings(true)}
                  >
                    Queue settings
                  </Menu.Item>
                </Menu.Content>
              </Menu>
            </>
          ) : null}
        </div>
        <div className="finding-inbox-heading-actions">
          <span className="finding-view-share" ref={setShareSlot} />
          {readOnly ? null : (
            <ControlTooltip
              label={selecting ? "Stop selecting" : "Select findings"}
              portal
              placement="below"
            >
              <Button
                variant="ghost"
                shape="square"
                icon={selecting ? <CheckIcon /> : <SelectIcon />}
                onClick={() => {
                  setSelecting((v) => !v);
                  setSelected([]);
                }}
                disabled={busy}
                aria-label={selecting ? "Done" : "Select"}
                aria-pressed={selecting}
              />
            </ControlTooltip>
          )}
          <ControlTooltip label="Export CSV" portal placement="below">
            <Button
              variant="ghost"
              shape="square"
              icon={<DownloadIcon />}
              aria-label={exporting ? "Exporting…" : "Export CSV"}
              disabled={busy || exporting || !queue?.total}
              onClick={() => void exportCsv()}
            />
          </ControlTooltip>
          <ControlTooltip label="Notifications" portal placement="below">
            <Button
              disabled={busy}
              variant="ghost"
              shape="square"
              className="finding-notifications"
              data-unread={unread ? true : undefined}
              icon={<NotificationsIcon />}
              aria-label={
                unread ? `Notifications, ${unread} unread` : "Notifications"
              }
              onClick={(e) => open({ kind: "notifications" }, e)}
            />
          </ControlTooltip>
        </div>
      </header>
      <div className="finding-inbox-toolbar">
        <SearchField
          label="Search findings"
          maxLength={200}
          placeholder="Search findings"
          value={search}
          onValueChange={setSearch}
        />
        <ControlTooltip label="Filters" portal placement="below">
          <Button
            variant="ghost"
            shape="square"
            className="finding-filters"
            aria-label={filterCount ? `Filters (${filterCount})` : "Filters"}
            data-active={filterCount ? true : undefined}
            onClick={(e) =>
              open(
                { kind: "filters", draft: { ...filters }, project: projectId },
                e,
              )
            }
            disabled={busy}
            icon={<FilterIcon />}
          />
        </ControlTooltip>
        <Menu>
          <ControlTooltip
            label={`Sort: ${sortLabels[sort]}`}
            portal
            placement="below"
          >
            <Menu.Trigger
              render={
                <Button
                  variant="ghost"
                  shape="square"
                  aria-label="Sort findings"
                  data-active={sort !== "default" || undefined}
                  icon={<SortIcon />}
                />
              }
            />
          </ControlTooltip>
          <Menu.Content align="end" className="finding-sort-menu">
            <Menu.RadioGroup
              value={sort}
              onValueChange={(value) => {
                setSort(value as FindingViewQuery["sort"]);
                setPage(1);
                setSelected([]);
              }}
            >
              {Object.entries(sortLabels).map(([value, label]) => (
                <Menu.RadioItem key={value} value={value}>
                  {label}
                </Menu.RadioItem>
              ))}
            </Menu.RadioGroup>
          </Menu.Content>
        </Menu>
        <FindingViews
          key={workspaceOwner}
          request={request}
          workspaceOwner={workspaceOwner}
          query={viewQuery}
          filtered={
            hasFilters || sort !== "default" || status !== "needs_review"
          }
          apply={applyView}
          slot={shareSlot}
          readOnly={readOnly}
        />
      </div>
      <FilterTabs
        className="finding-inbox-tabs"
        label="Review status"
        value={status}
        options={(
          [
            ["needs_review", "Open"],
            ["mine", "Assigned to me"],
            ["reviewed", "Done"],
            ["snoozed", "Snoozed"],
          ] as const
        ).map(([key, label]) => [
          key,
          <>
            {label}
            {/* Its room is kept while the list loads, so no tab moves. */}
            {status === key ? <span>{queue?.total}</span> : null}
          </>,
        ])}
        onChange={(next) => {
          setStatus(next);
          setPage(1);
          setSelected([]);
        }}
      ></FilterTabs>
      {selecting ? (
        <div className="finding-inbox-active">
          <Button
            variant="ghost"
            size="sm"
            onClick={() =>
              setSelected(
                selected.length === queue?.items.length
                  ? []
                  : queue?.items.map((f) => f.id) || [],
              )
            }
          >
            {selected.length === queue?.items.length
              ? "Deselect page"
              : "Select page"}
          </Button>
        </div>
      ) : null}
      {filterCount ? (
        <div className="finding-inbox-active">
          {projectId ? (
            <Button
              size="sm"
              aria-label={`Remove project filter: ${projectName}`}
              onClick={() => {
                setProjectId("");
                setPage(1);
              }}
            >
              {projectName}
              <RemoveIcon size={12} />
            </Button>
          ) : null}
          {hasDate ? (
            <Button
              size="sm"
              aria-label={`Remove Created: ${filters.createdPeriod === "custom" ? `${filters.createdFrom || "Any time"} to ${filters.createdTo || "now"}` : datePeriodLabels[filters.createdPeriod]} filter`}
              onClick={() =>
                changeFilters({
                  ...filters,
                  createdPeriod: "all",
                  createdFrom: undefined,
                  createdTo: undefined,
                })
              }
            >
              Created:{" "}
              {filters.createdPeriod === "custom"
                ? `${filters.createdFrom || "Any time"} to ${filters.createdTo || "now"}`
                : datePeriodLabels[filters.createdPeriod]}
              <RemoveIcon size={12} />
            </Button>
          ) : null}
          {active.map(([key, value]) => (
            <Button
              key={key}
              size="sm"
              aria-label={
                typeof value === "boolean"
                  ? `Remove ${filterLabel(key, value).toLowerCase()} filter`
                  : `Remove ${key} filter: ${filterLabel(key, value)}`
              }
              variant="secondary"
              onClick={() =>
                changeFilters({
                  ...filters,
                  [key]: typeof value === "boolean" ? false : "",
                })
              }
            >
              {filterLabel(key, value)}
              <RemoveIcon size={12} />
            </Button>
          ))}
          <Button variant="ghost" size="sm" onClick={clear}>
            Clear filters
          </Button>
        </div>
      ) : null}
      <div
        className="finding-inbox-list"
        aria-busy={loading || undefined}
        ref={list}
        onKeyDown={moveBetweenRows}
      >
        {error ? (
          <EmptyState
            role="alert"
            icon={<WarningIcon size={20} />}
            title="Can't load findings"
            action={
              <Button
                onClick={() => {
                  setError("");
                  refresh();
                  void loadWorkspaces();
                }}
              >
                Retry findings
              </Button>
            }
          >
            {error}
          </EmptyState>
        ) : null}
        {mutation.state === "settled" && !panel ? (
          <p
            role={mutation.failed ? "alert" : "status"}
            className="inbox-feedback"
          >
            {mutation.message}
          </p>
        ) : null}
        {loading && queue ? (
          <p role="status" className="inbox-loading sr-only">
            Updating findings…
          </p>
        ) : null}
        {!queue && !error ? <FindingRowsPlaceholder /> : null}
        {workspaceOwner ? (
          <FindingList
            key={workspaceOwner}
            items={items}
            workflow={queue?.workflow || []}
            openId={pane?.openId}
            seen={seen.current}
            onOpen={
              pane
                ? (item, event) => {
                    // Leave new tabs and windows to the browser.
                    if (
                      event.button ||
                      event.metaKey ||
                      event.ctrlKey ||
                      event.shiftKey ||
                      event.altKey
                    )
                      return;
                    event.preventDefault();
                    // Enter reads the finding; a click only opens it.
                    openRow(item.id, event.detail === 0);
                  }
                : undefined
            }
            assignees={assignees}
            expanded={hasFilters}
            actions={
              readOnly
                ? undefined
                : {
                    disabled: busy,
                    assign: (item, e) => beginManage([item.id], "assign", e),
                    manage: (item, e) => beginManage([item.id], "manage", e),
                    markFixed: selectedWorkspace?.current
                      ? markFixed
                      : undefined,
                  }
            }
            selection={
              selecting
                ? (item) => (
                    <Checkbox
                      aria-label={`Select ${item.title}`}
                      checked={selected.includes(item.id)}
                      disabled={busy}
                      onCheckedChange={() =>
                        setSelected((xs) =>
                          xs.includes(item.id)
                            ? xs.filter((x) => x !== item.id)
                            : [...xs, item.id],
                        )
                      }
                    />
                  )
                : undefined
            }
          />
        ) : null}
        {queue && !queue.items.length && !loading && !error ? (
          <div className="finding-inbox-empty">
            {hasFilters ? (
              <EmptyState
                icon={<SearchIcon size={20} />}
                title="No findings match these filters."
                action={
                  <Button onClick={clear}>Clear search and filters</Button>
                }
              />
            ) : status === "needs_review" &&
              !hasFindings &&
              selectedWorkspace?.current ? (
              empty
            ) : (
              <EmptyState
                icon={<BugIcon size={20} />}
                title={
                  status === "snoozed"
                    ? "No snoozed findings."
                    : status === "reviewed"
                      ? "No done findings yet."
                      : status === "mine"
                        ? "No open findings are assigned to you."
                        : hasFindings
                          ? "No findings to review."
                          : "No findings in this workspace."
                }
              />
            )}
          </div>
        ) : null}
        {queue && queue.total > queue.pageSize ? (
          <Pagination
            page={page}
            perPage={queue.pageSize}
            totalCount={queue.total}
            setPage={(v) => {
              setPage(v);
              setSelected([]);
            }}
            controls="simple"
          />
        ) : null}
        {queue || error ? (
          <LockedFeature name="UI and UX findings" className="finding-locked" />
        ) : null}
      </div>
      {selecting && selected.length ? (
        <div
          className="finding-inbox-bulk"
          role="region"
          aria-label="Selected findings"
        >
          <span>{selected.length} selected</span>
          <Button
            variant="secondary"
            disabled={busy}
            onClick={(e) => beginManage(selected, "assign", e)}
          >
            Assign
          </Button>
          <Button
            variant="secondary"
            disabled={busy}
            onClick={(e) => beginManage(selected, "priority", e)}
          >
            Priority
          </Button>
          <Button
            variant="primary"
            disabled={busy}
            onClick={() => void perform(selected, "read")}
          >
            {busy ? "Saving…" : "Mark read"}
          </Button>
        </div>
      ) : null}
      <Dialog.Root
        open={!!panel}
        onOpenChange={(value) => {
          if (!value) close();
        }}
      >
        {panel ? (
          <DialogFrame
            id="finding-inbox-panel"
            title={
              panel.kind === "filters"
                ? "Filters"
                : panel.kind === "notifications"
                  ? "Notifications"
                  : panel.kind === "manage"
                    ? "Manage finding"
                    : panel.kind === "assign"
                      ? "Assign findings"
                      : "Set priority"
            }
            onClose={close}
            closeDisabled={busy}
            footer={
              panel.kind === "filters" ? (
                <>
                  <Button
                    variant="ghost"
                    onClick={() =>
                      setPanel({
                        ...panel,
                        draft: { ...noFilters },
                        project: "",
                      })
                    }
                  >
                    Reset
                  </Button>
                  <Button
                    variant="primary"
                    disabled={
                      !findingDateInputSchema.safeParse(panel.draft).success
                    }
                    onClick={() => {
                      changeFilters(panel.draft);
                      setProjectId(panel.project);
                      close();
                    }}
                  >
                    Apply filters
                  </Button>
                </>
              ) : "ids" in panel ? (
                <>
                  <Button variant="secondary" disabled={busy} onClick={close}>
                    Cancel
                  </Button>
                  {panel.kind === "manage" ? (
                    <LinkButton
                      href={`#finding/${panel.ids[0]}`}
                      aria-disabled={busy || undefined}
                      onClick={(event) => {
                        if (busy) event.preventDefault();
                        else close();
                      }}
                    >
                      Open full report
                    </LinkButton>
                  ) : null}
                  <Button
                    variant="primary"
                    disabled={
                      busy ||
                      !Object.keys(changes).length ||
                      changes.snoozedUntil === ""
                    }
                    onClick={() => void perform(panel.ids, changes)}
                  >
                    {busy
                      ? "Saving…"
                      : mutation.state === "settled" && mutation.failed
                        ? "Retry failed"
                        : "Save changes"}
                  </Button>
                </>
              ) : undefined
            }
          >
            {panel.kind === "filters" ? (
              <div className="finding-inbox-fields">
                <Select
                  label="Project"
                  aria-label="Filter by project"
                  placeholder="All projects"
                  value={panel.project || null}
                  items={{
                    "": "All projects",
                    ...Object.fromEntries(
                      (queue?.projects || []).map((p) => [p.id, p.name]),
                    ),
                  }}
                  onValueChange={(v) =>
                    setPanel({ ...panel, project: String(v || "") })
                  }
                />
                <FindingDateFields
                  value={panel.draft}
                  change={(dates) =>
                    setPanel({
                      ...panel,
                      draft: {
                        ...panel.draft,
                        ...dates,
                        createdFrom: dates.createdFrom,
                        createdTo: dates.createdTo,
                      },
                    })
                  }
                />
                <Select
                  label="Severity"
                  aria-label="Filter by severity"
                  value={panel.draft.severity || null}
                  placeholder="All severities"
                  items={{
                    "": "All severities",
                    critical: "Critical",
                    high: "High",
                    medium: "Medium",
                    low: "Low",
                  }}
                  onValueChange={(v) =>
                    setPanel({
                      ...panel,
                      draft: { ...panel.draft, severity: String(v || "") },
                    })
                  }
                />
                <Select
                  label="Priority"
                  aria-label="Filter by priority"
                  value={panel.draft.priority || null}
                  placeholder="All priorities"
                  items={{
                    "": "All priorities",
                    urgent: "Urgent",
                    high: "High",
                    normal: "Normal",
                    low: "Low",
                  }}
                  onValueChange={(v) =>
                    setPanel({
                      ...panel,
                      draft: { ...panel.draft, priority: String(v || "") },
                    })
                  }
                />
                <Select
                  label="State"
                  aria-label="Filter by state"
                  value={panel.draft.state || null}
                  placeholder="All states"
                  items={{ "": "All states", ...workflow }}
                  onValueChange={(v) =>
                    setPanel({
                      ...panel,
                      draft: { ...panel.draft, state: String(v || "") },
                    })
                  }
                />
                <Select
                  label="Assignee"
                  aria-label="Filter by assignee"
                  value={panel.draft.assignee || null}
                  placeholder="Anyone"
                  items={{ "": "Anyone", ...assignees }}
                  onValueChange={(v) =>
                    setPanel({
                      ...panel,
                      draft: { ...panel.draft, assignee: String(v || "") },
                    })
                  }
                />
                {queue?.tags.length || panel.draft.tag ? (
                  <Select
                    label="Tag"
                    aria-label="Filter by tag"
                    value={panel.draft.tag || null}
                    placeholder="Any tag"
                    items={{
                      "": "Any tag",
                      ...Object.fromEntries(
                        [
                          ...new Set([
                            ...(queue?.tags || []),
                            ...(panel.draft.tag ? [panel.draft.tag] : []),
                          ]),
                        ].map((tag) => [tag, tag]),
                      ),
                    }}
                    onValueChange={(v) =>
                      setPanel({
                        ...panel,
                        draft: { ...panel.draft, tag: String(v || "") },
                      })
                    }
                  />
                ) : null}
                <div className="finding-inbox-checks">
                  <Checkbox
                    label="Has a suggested fix"
                    checked={panel.draft.actionableOnly}
                    onCheckedChange={(v) =>
                      setPanel({
                        ...panel,
                        draft: { ...panel.draft, actionableOnly: v },
                      })
                    }
                  />
                  <Checkbox
                    label="Unread only"
                    checked={panel.draft.unreadOnly}
                    onCheckedChange={(v) =>
                      setPanel({
                        ...panel,
                        draft: { ...panel.draft, unreadOnly: v },
                      })
                    }
                  />
                </div>
              </div>
            ) : null}
            {panel.kind === "notifications" ? (
              <div className="finding-inbox-options">
                {notifications.length ? (
                  notifications.map((n) => (
                    <Button
                      key={n.id}
                      variant="ghost"
                      onClick={() => void openNotification(n)}
                    >
                      {n.kind === "snooze_due" ? "Snooze ended: " : ""}
                      {n.title}
                      {!n.readAt ? (
                        <span
                          className="unread-dot"
                          role="img"
                          aria-label="Unread notification"
                        />
                      ) : null}
                    </Button>
                  ))
                ) : (
                  <p>No notifications yet.</p>
                )}
              </div>
            ) : null}
            {"ids" in panel ? (
              <>
                <div className="finding-inbox-fields">
                  {panel.kind !== "assign" ? (
                    <Select
                      disabled={busy}
                      label="Priority"
                      aria-label="Priority"
                      value={panel.draft.priority || null}
                      placeholder="Choose priority"
                      items={{
                        urgent: "Urgent",
                        high: "High",
                        normal: "Normal",
                        low: "Low",
                      }}
                      onValueChange={(v) =>
                        setPanel({
                          ...panel,
                          draft: { ...panel.draft, priority: String(v) },
                        })
                      }
                    />
                  ) : null}
                  {panel.kind !== "priority" ? (
                    <Select
                      disabled={busy}
                      label="Assignee"
                      aria-label="Assignee"
                      value={
                        panel.draft.assigneeId === null
                          ? "unassigned"
                          : panel.draft.assigneeId || null
                      }
                      placeholder="Choose assignee"
                      items={assignees}
                      onValueChange={(v) =>
                        setPanel({
                          ...panel,
                          draft: {
                            ...panel.draft,
                            assigneeId: v === "unassigned" ? null : String(v),
                          },
                        })
                      }
                    />
                  ) : null}
                  {panel.kind === "manage" ? (
                    <SnoozeField
                      value={panel.draft.snoozedUntil ?? null}
                      disabled={busy}
                      onChange={(snoozedUntil) =>
                        setPanel({
                          ...panel,
                          draft: { ...panel.draft, snoozedUntil },
                        })
                      }
                    />
                  ) : null}
                  {panel.kind === "manage" ? (
                    <Select
                      disabled={busy}
                      label="State"
                      aria-label="State"
                      value={panel.draft.state || "triage"}
                      items={Object.fromEntries(
                        (queue?.workflow || [])
                          .filter(
                            (s) =>
                              s.category === "open" ||
                              s.key ===
                                queue?.items.find((f) => f.id === panel.ids[0])
                                  ?.queueState,
                          )
                          .map((s) => [s.key, s.name]),
                      )}
                      onValueChange={(v) =>
                        setPanel({
                          ...panel,
                          draft: { ...panel.draft, state: String(v) },
                        })
                      }
                    />
                  ) : null}
                </div>
                {mutation.state === "settled" ? (
                  <p
                    role={mutation.failed ? "alert" : "status"}
                    className="inbox-feedback"
                  >
                    {mutation.message}
                  </p>
                ) : null}
              </>
            ) : null}
          </DialogFrame>
        ) : null}
      </Dialog.Root>
      {settings && selectedWorkspace ? (
        <DeferredContent
          title={
            selectedWorkspace.current
              ? "Finding queue settings"
              : selectedWorkspace.name
          }
          close={() => setSettings(false)}
        >
          <FindingQueueSettingsDialog
            workspace={selectedWorkspace}
            request={request}
            close={() => setSettings(false)}
            saved={() => {
              refresh();
              void loadWorkspaces();
            }}
          />
        </DeferredContent>
      ) : null}
    </section>
  );
}
