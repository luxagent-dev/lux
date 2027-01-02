import { keptPagesOf, rememberFindings } from "./early-reads.ts";
import { Readout } from "./uiarc/animated-counter/animated-counter";
import ArcButton from "./uiarc/button/button";
import {
  dashboardHash,
  openedFindingQueue,
  replaceAddress,
} from "./address.ts";
import { onPageReturn, pageAttended } from "./attention.ts";
import { FindingDateFields } from "./finding-date-fields.tsx";
import { useTypingDelay } from "./typing-delay.ts";
import { readFindingTeam } from "./finding-team.ts";
import {
  datePeriodLabels,
  findingDateInputSchema,
  type FindingDates,
} from "../src/finding-dates.ts";
import { SnoozeField } from "./finding-snooze.tsx";
import { FindingViews, type FindingViewActions } from "./finding-views.tsx";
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
  useContext,
  type ReactNode,
} from "react";
import { Button, LinkButton } from "./arc/button.tsx";
import { EmptyState } from "./arc/empty-state.tsx";
import { Select } from "./arc/select.tsx";
import { Checkbox } from "@cloudflare/kumo/components/checkbox";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Menu } from "./arc/menu.tsx";
import { Pagination } from "@cloudflare/kumo/components/pagination";
import {
  CloseIcon,
  BugIcon,
  FilterIcon,
  SearchIcon,
  WarningIcon,
} from "./icons.tsx";
import {
  FilterChips,
  severityLabels,
  type FilterChip,
} from "./filter-chips.tsx";
import { FindingList } from "./finding-list.tsx";
import { FINDINGS_PAGE } from "./finding-list-page.ts";
import { findingHref, isFindingAddress } from "./finding-address.ts";
import { pageKey } from "./page-keys.ts";
import {
  historyPage,
  listEntry,
  listShownAt,
  listPageAt,
  rememberListAt,
  savedFindingView,
  savedListPage,
  saveFindingView,
  saveListPage,
  updateFindingView,
} from "./finding-view-memory.ts";
import { isFindingSnoozed } from "../src/finding-snooze-status.ts";
import { FindingRowsPlaceholder } from "./finding-list-placeholder.tsx";
import { VisibleSidebarProject, ControlTooltip } from "./ui.tsx";
import { DialogFrame } from "./dialog/dialog.tsx";
import { DeferredContent, lazy } from "./deferred.tsx";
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
import { routeFromLocation } from "./model.ts";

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
const statusLabels: Record<Status, string> = {
  needs_review: "Open",
  mine: "Assigned to me",
  reviewed: "Done",
  snoozed: "Snoozed",
  all: "All findings",
};
const roleLabel: Record<FindingWorkspace["role"], string> = {
  owner: "Owner",
  admin: "Admin",
  member: "Member",
};

const markRead = (queue: FindingQueue, ids: Set<string>): FindingQueue =>
  queue.items.some((item) => ids.has(item.id) && !item.readAt)
    ? {
        ...queue,
        items: queue.items.map((item) =>
          ids.has(item.id) && !item.readAt
            ? { ...item, readAt: new Date().toISOString() }
            : item,
        ),
      }
    : queue;

/** The open findings, in the usual order. */
const usualView = () =>
  findingViewQuerySchema.parse({
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    snooze: "active",
    feedStatus: "needs_review",
  });

/** Whether the address is still the list's, or a finding's beside it. */
const onFindings = () =>
  ["findings", "finding"].includes(routeFromLocation(window.location).name);

export function FindingInbox({
  request,
  openWorkspace,
  search,
  setSearch,
  projectId,
  setProjectId,
  empty,
  restartNotice,
  hasFindings,
  companyName,
  readOnly = false,
  changed,
  changes: outsideChanges = 0,
  beside,
}: {
  /** The open company workspace, or nothing in a personal one. */
  companyName?: string;
  request: RequestFn;
  /** The open workspace's owner, when it is known before the list loads. */
  openWorkspace?: string;
  search: string;
  setSearch: (v: string) => void;
  projectId: string;
  setProjectId: (v: string) => void;
  empty: ReactNode;
  restartNotice?: ReactNode;
  hasFindings: boolean;
  /** The person's role may read findings but not change them. */
  readOnly?: boolean;
  /** Called after a change that can move findings between lists. */
  changed?: () => void;
  /** Grows when a finding changes outside this list, so it is read again. */
  changes?: number;
  /** On wide screens the list stays beside the finding it opened. */
  beside?: {
    openId?: string;
    /** The open finding as last loaded. */
    finding?: FindingQueueItem;
    /** The finding last saved as read. */
    read?: { id: string };
  };
}) {
  const split = !!beside;
  const openId = beside?.openId;
  const [workspaces, setWorkspaces] = useState<FindingWorkspace[]>([]);
  const [workspaceOwner, setWorkspaceOwner] = useState("");
  const [members, setMembers] = useState<
    { userId: string; email: string; role: string }[]
  >([]);
  const [queue, setQueue] = useState<FindingQueue>();
  // The request that the list on screen answers, to keep it under.
  const shownList = useRef("");
  useEffect(() => {
    if (queue && shownList.current)
      keptPagesOf(request).set(shownList.current, queue);
  }, [queue, request]);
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
  const views = useRef<FindingViewActions>(null);
  const filterTrigger = useRef<HTMLButtonElement>(null);
  // Kept from before a reload, until the list it belongs to is on screen.
  const restore = useRef<{ page: number; top: number } | undefined>(undefined);
  const shownHash = useRef("");
  // The row last opened, or the one the keyboard is on.
  const [cursor, setCursor] = useState(() => savedFindingView()?.selected);
  // Rows read here, which a list of unread findings would drop from under the
  // reader. They belong to one page of one view.
  const [kept, setKept] = useState<{
    view: string;
    rows: { item: FindingQueueItem; index: number }[];
  }>({ view: "", rows: [] });
  const readTimes = useRef(new Map<string, number>());
  const [notifications, setNotifications] = useState<Notification[]>([]);
  const sequence = useRef(0),
    alive = useRef(true),
    panelTrigger = useRef<HTMLElement | null>(null);
  const inbox = useRef<HTMLElement | null>(null);
  const busy = mutation.state === "running";
  const bulk =
    panel?.kind === "assign" || panel?.kind === "priority" ? panel : null;
  // Selecting a row does not reload the list. Include the current selection
  // on the next refresh, even if a failed save owns an off-page retry.
  const selection = useRef<string[]>([]);
  selection.current = bulk?.ids ?? selected;
  const savingOrRetrying =
    busy || (mutation.state === "settled" && mutation.failed > 0);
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
  // The open workspace's own findings, once the workspaces have loaded.
  const ownWorkspace = useRef("");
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
  // Where the list is in the browser's history, and its address there. The
  // address stays as it was opened until a person changes the list: writing it
  // sooner could write over a page they have just chosen.
  const listPage = useRef(savedListPage()?.page ?? "");
  const listAddress = useRef("");
  // The page and address that the filters on screen belong to.
  const shownEntry = useRef("");
  // A pending render of the previous list can finish after Back. Only the
  // render with the requested filters may start tracking edits again.
  const requested = useRef(0);
  const [applied, setApplied] = useState(0);
  const shownQuery = useRef<string>(undefined);
  const edited = useRef(false);
  useEffect(() => {
    const read = (event?: HashChangeEvent) => {
      if (!onFindings()) return;
      try {
        setLocationError("");
        const saved = savedFindingView();
        let hash = dashboardHash();
        if (!isFindingAddress(hash)) {
          listPage.current = historyPage();
          const left = savedListPage();
          // Back from a finding whose list changed beside it.
          if (left?.hash && left.page === listPage.current) {
            hash = left.hash;
            replaceAddress(hash);
            listPage.current = historyPage();
          }
          // What another page left is of no use from here on.
          saveListPage({ page: listPage.current });
          listAddress.current = hash;
          const entry = listEntry(listPage.current, hash);
          shownEntry.current = entry;
          // As this page last showed it: here before, or before a reload.
          hash =
            listShownAt(entry) ?? (saved?.entry === entry ? saved.hash : hash);
          // Already on screen.
          if (event && hash && hash === shownHash.current) return;
        } else if (event) {
          // Back to a short finding path replays the route without an old
          // fragment. It must not erase the edits left for the next Back.
          if (event.oldURL && !isFindingAddress(event.oldURL))
            saveListPage({ page: listPage.current });
          return;
        }
        // Beside a finding opened by its own address, the list as it was left.
        if (isFindingAddress(hash)) {
          const queue = openedFindingQueue();
          hash =
            saved?.hash ?? (queue ? findingViewHash(usualView(), queue) : "");
          shownEntry.current = saved?.entry ?? "";
        }
        // An address without filters asks for the usual ones, not for those on
        // screen: a filter nobody asked for would hide findings.
        const view = findingViewLocation(hash) ?? { query: usualView() };
        if (saved?.hash === hash) restore.current = saved;
        linkWorkspace.current = view.workspaceOwner || "";
        if (view.workspaceOwner) setWorkspaceOwner(view.workspaceOwner);
        // A project link names a project of the open workspace.
        else if (view.query.projectId) {
          localStorage.removeItem("lux-finding-workspace");
          setWorkspaceOwner(ownWorkspace.current);
        }
        // The queue on screen may be one this workspace can't open.
        else if (event)
          window.dispatchEvent(new Event("lux:finding-workspace"));
        applyView(view.query);
        shownQuery.current = undefined;
        edited.current = false;
        setApplied(++requested.current);
        if (restore.current) setPage(restore.current.page);
        else if (shownEntry.current) setPage(listPageAt(shownEntry.current));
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
  const query = JSON.stringify(viewQuery);
  useEffect(() => {
    if (!locationReady || locationError || applied !== requested.current)
      return;
    if (shownQuery.current && shownQuery.current !== query)
      edited.current = true;
    shownQuery.current = query;
    if (!viewHash) return;
    shownHash.current = viewHash;
    // Opened beside a finding, the list still belongs to the page before it.
    if (listAddress.current)
      shownEntry.current = listEntry(listPage.current, listAddress.current);
    if (!edited.current) {
      rememberListAt(shownEntry.current, viewHash, page);
      return;
    }
    edited.current = false;
    // An open finding keeps its own address.
    if (isFindingAddress(dashboardHash())) {
      updateFindingView({ hash: viewHash, page: 1, top: 0 });
      const left = savedListPage();
      if (left) saveListPage({ page: left.page, hash: viewHash });
      rememberListAt(shownEntry.current, viewHash, page);
      return;
    }
    // Any other address belongs to a page someone just chose.
    if (!onFindings() || dashboardHash() !== listAddress.current) return;
    replaceAddress(viewHash);
    listAddress.current = viewHash;
    listPage.current = historyPage();
    shownEntry.current = listEntry(listPage.current, viewHash);
    rememberListAt(shownEntry.current, viewHash, page);
  });
  // Remember the list for a reload, a return from a finding, and the steps
  // from one finding to the next.
  const selectedRow = useRef(cursor);
  selectedRow.current = cursor;
  const rows = useRef<HTMLDivElement>(null);
  const shown = useRef<{ ids: string[]; total: number }>({ ids: [], total: 0 });
  const saveView = useRef<() => void>(undefined);
  const openRow = useRef(openId);
  openRow.current = openId;
  useEffect(() => {
    if (!viewHash || !queue || queue.page !== page) return;
    // Beside a finding the rows scroll on their own.
    const scroller = split ? rows.current! : window;
    const position = () => (split ? rows.current?.scrollTop : window.scrollY);
    const { ids, total } = shown.current;
    let top = position() ?? 0;
    const save = () => {
      // The finding being opened is on another page, already saved with these.
      const saved = savedFindingView();
      const route = routeFromLocation(window.location);
      const opening = route.name === "finding" && route.id;
      if (
        opening &&
        !ids.includes(opening) &&
        saved?.hash === viewHash &&
        [opening, ...ids].every((id) => saved.ids.includes(id))
      )
        return;
      saveFindingView({
        hash: viewHash,
        entry: shownEntry.current,
        page,
        top,
        ids,
        start: (page - 1) * FINDINGS_PAGE,
        total,
        selected: selectedRow.current,
      });
    };
    const scrolled = () => {
      top = position() ?? top;
    };
    const waiting = restore.current;
    if (waiting) {
      restore.current = undefined;
      top = waiting.top;
      requestAnimationFrame(() => scroller.scrollTo({ top: waiting.top }));
    }
    save();
    saveView.current = save;
    scroller.addEventListener("scroll", scrolled, { passive: true });
    window.addEventListener("pagehide", save);
    return () => {
      scroller.removeEventListener("scroll", scrolled);
      window.removeEventListener("pagehide", save);
      // The open finding has moved on to another page, which is saved instead.
      if (split && openRow.current && !ids.includes(openRow.current)) return;
      // Leaving Findings has already forgotten the list; keep it that way.
      if (/^#findings?([/?]|$)/.test(dashboardHash())) save();
    };
  }, [viewHash, page, queue, split, kept]);
  // The list follows the finding beside it, onto its next page too, and only
  // moves when that row is out of sight.
  const followed = useRef<string>(undefined);
  const [arrivedWith] = useState(savedFindingView);
  const openFinding =
    beside?.finding?.id === openId ? beside?.finding : undefined;
  useEffect(() => {
    if (!split || !openId) followed.current = undefined;
    if (!queue || queue.page !== page) return;

    // Reading the last unread finding can empty its page on the server.
    // Count the row kept beside the detail, even while that detail loads.
    const following = split && openId && followed.current !== openId;
    let index = openId ? shown.current.ids.indexOf(openId) : -1;
    const saved =
      following && index < 0
        ? [savedFindingView(), arrivedWith].find(
            (view) => view?.hash === viewHash && view.ids.includes(openId),
          )
        : undefined;
    const at =
      saved && openId ? saved.start + saved.ids.indexOf(openId) : undefined;
    const last = Math.max(1, Math.ceil(queue.total / queue.pageSize));
    const next =
      at !== undefined
        ? Math.floor(at / FINDINGS_PAGE) + 1
        : shown.current.ids.length
          ? page
          : Math.min(page, last);
    if (next !== page) {
      setPage(next);
      return;
    }
    if (!following || !openId) return;
    if (index < 0) {
      if (at === undefined) {
        followed.current = openId;
        return;
      }
      if (!openFinding) return;
      index = at - (page - 1) * FINDINGS_PAGE;
    }
    followed.current = openId;
    setCursor(openId);
    selectedRow.current = openId;
    saveView.current?.();
    rows.current
      ?.querySelector(`[data-finding-id="${CSS.escape(openId)}"]`)
      ?.scrollIntoView({ block: "nearest" });
    const item = queue.items.find((row) => row.id === openId) ?? openFinding;
    if (item && filters.unreadOnly)
      setKept((current) => {
        const view = `${viewHash} ${page}`;
        const others = current.view === view ? current.rows : [];
        return {
          view,
          rows: [
            ...others.filter((row) => row.item.id !== openId),
            { item, index },
          ],
        };
      });
  }, [
    split,
    openId,
    openFinding,
    arrivedWith,
    queue,
    viewHash,
    page,
    filters.unreadOnly,
  ]);
  // The dot goes as soon as the finding is saved as read.
  const read = beside?.read;
  useEffect(() => {
    if (!read) return;
    readTimes.current.set(read.id, Date.now());
    setQueue((current) => current && markRead(current, new Set([read.id])));
  }, [read]);
  const loadWorkspaces = useCallback(async () => {
    const all = await request<FindingWorkspace[]>(
      "/api/findings/workspaces",
    ).catch((cause) => {
      if (alive.current)
        setError(
          cause instanceof Error ? cause.message : "Cannot load workspaces.",
        );
      return null;
    });
    if (!all) return;
    if (!alive.current) return;
    // A company workspace opens only its own findings. Queues shared with the
    // person stay behind in their personal workspace.
    const own = all.find((w) => w.current);
    ownWorkspace.current = own?.owner ?? "";
    const values = own?.owner.startsWith("workspace:") ? [own] : all;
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
    // A link or a queue chosen before may name another workspace. Otherwise
    // the list opens on this one, so it need not wait for the others.
    const chosen = localStorage.getItem("lux-finding-workspace");
    if (
      !openWorkspace ||
      linkWorkspace.current ||
      (chosen &&
        chosen !== openWorkspace &&
        !openWorkspace.startsWith("workspace:"))
    )
      return;
    ownWorkspace.current ||= openWorkspace;
    setWorkspaceOwner((current) => current || openWorkspace);
  }, [openWorkspace]);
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
    void readFindingTeam(request, workspaceOwner)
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
    // Coming back to a list shows it as it was left, while it is read again.
    const listKey =
      "findings " +
      JSON.stringify([
        listQuery(search, projectId, filters, sort, status, workspaceOwner),
        page,
      ]);
    if (!shownList.current) {
      const kept = keptPagesOf(request).get<FindingQueue>(listKey);
      if (kept) {
        shownList.current = listKey;
        setQueue(kept);
      }
    }
    const timer = window.setTimeout(() => {
      setLoading(true);
      setError("");
      const started = Date.now();
      const selectedIds = selection.current;
      const query = {
        ...(selectedIds.length ? { selectedIds } : {}),
        ...listQuery(search, projectId, filters, sort, status, workspaceOwner),
        page,
        pageSize: FINDINGS_PAGE,
      };
      void request<FindingQueue>("/api/findings/search", "POST", query)
        .then((value) => {
          if (attempt !== sequence.current) return;
          // A box checked while this request was in flight might already
          // have moved off the page. Ask about it before dropping anything.
          if (
            selection.current.some(
              (id) =>
                !selectedIds.includes(id) &&
                !value.items.some((item) => item.id === id),
            )
          ) {
            refresh();
            return;
          }
          // An answer from before a finding was read still calls it unread.
          const since = [...readTimes.current]
            .filter(([, time]) => time > started)
            .map(([id]) => id);
          // A finding opened from here can start its reads with the click.
          rememberFindings(request, value.items, workspaceOwner);
          shownList.current = listKey;
          setQueue(markRead(value, new Set(since)));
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
    outsideChanges,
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
  // Keep the list moving after the person opens another finding.
  const drafting = queue?.items.some(
    (item) =>
      item.repairProgress &&
      ["queued", "drafting", "publishing"].includes(item.repairProgress),
  );
  useEffect(() => {
    if (!drafting || loading) return;
    const timer = window.setInterval(() => {
      if (pageAttended()) setRevision((v) => v + 1);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [drafting, loading]);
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
  // The menu that asked closes first, so its button is what gets focus back.
  const openFromMenu = (next: Panel) =>
    open(next, { currentTarget: filterTrigger.current! });
  const closePanel = () => {
    setPanel(null);
    requestAnimationFrame(() => {
      if (panelTrigger.current?.isConnected) panelTrigger.current.focus();
      else filterTrigger.current?.focus();
    });
  };
  const close = () => {
    if (!busy) closePanel();
  };
  const showStatus = (next: Status) => {
    setStatus(next);
    setPage(1);
    setSelected([]);
  };
  const changeSort = (next: FindingViewQuery["sort"]) => {
    setSort(next);
    setPage(1);
    setSelected([]);
  };
  const changeFilters = (next: Filters) => {
    setFilters(next);
    setPage(1);
    setSelected([]);
  };
  const clear = () => {
    setSearch("");
    setProjectId("");
    setSort("default");
    setStatus("needs_review");
    changeFilters({ ...noFilters, timeZone: filters.timeZone });
  };
  const selectedWorkspace = workspaces.find((w) => w.owner === workspaceOwner);
  const projectName =
    queue?.projects?.find((p) => p.id === projectId)?.name || "Project";
  const unread = notifications.filter((n) => !n.readAt).length;
  const changeWorkspace = (owner: string) => {
    if (!owner || owner === workspaceOwner) return;
    shownList.current = "";
    setQueue(undefined);
    setSelected([]);
    setSelecting(false);
    setMembers([]);
    clear();
    linkWorkspace.current = "";
    edited.current = true;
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
  const hasFilters = !!(search || projectId || active.length || hasDate);
  const items = [...(queue?.items || [])];
  if (kept.view === `${viewHash} ${page}` && filters.unreadOnly)
    for (const { item, index } of kept.rows) {
      const row = item.id === beside?.finding?.id ? beside.finding : item;
      const category = queue?.workflow.find(
        ({ key }) => key === (row.queueState || "triage"),
      )?.category;
      // Reading keeps a row here. Closing or snoozing it does not.
      const leaves =
        ["needs_review", "mine"].includes(status) &&
        (category !== "open" || isFindingSnoozed(row));
      if (!leaves && !items.some(({ id }) => id === item.id))
        items.splice(index, 0, {
          ...row,
          readAt: row.readAt ?? new Date().toISOString(),
        });
    }
  shown.current = {
    ids: items.map(({ id }) => id),
    total: (queue?.total ?? 0) + items.length - (queue?.items.length ?? 0),
  };
  // A row can still match after it moves to a different page. A submitted
  // change keeps its own failures even when they no longer match.
  const matches = (id: string) =>
    shown.current.ids.includes(id) ||
    !!queue?.matchingSelectedIds?.includes(id);
  if (selected.some((id) => !matches(id)))
    setSelected(selected.filter(matches));
  const hidden = bulk ? bulk.ids.filter((id) => !matches(id)).length : 0;
  const pageIds = items.map((item) => item.id);
  const pageSelected =
    pageIds.length > 0 && pageIds.every((id) => selected.includes(id));
  const withPage = [...new Set([...selected, ...pageIds])];
  if (bulk && hidden && !savingOrRetrying) {
    const ids = bulk.ids.filter(matches);
    if (ids.length) setPanel({ ...bulk, ids });
    else closePanel();
  }

  // The keys work from anywhere on the page, not only from a focused row.
  useEffect(() => {
    const step = (event: globalThis.KeyboardEvent) => {
      const by = { j: 1, ArrowDown: 1, k: -1, ArrowUp: -1 }[event.key];
      const target = event.target as Element;
      // Beside a finding, only a row that shows its focus opens.
      const open = !split && event.key === "Enter" && target === document.body;
      if ((!by && !open) || event.shiftKey || !pageKey(event)) return;
      const links = [
        ...(rows.current?.querySelectorAll<HTMLElement>(
          ".finding-list-title a",
        ) || []),
      ];
      const at = links.findIndex(
        (link) =>
          link.closest<HTMLElement>("[data-finding-id]")?.dataset.findingId ===
          selectedRow.current,
      );
      if (!by) {
        links[at]?.click();
        return;
      }
      // Arrows still scroll from a control outside the rows.
      if (
        event.key.startsWith("Arrow") &&
        target !== document.body &&
        !rows.current?.contains(target)
      )
        return;
      const next = links[at < 0 ? (by > 0 ? 0 : links.length - 1) : at + by];
      event.preventDefault();
      next?.focus({ preventScroll: true });
      next?.closest("li")?.scrollIntoView({ block: "nearest" });
    };
    document.addEventListener("keydown", step);
    return () => document.removeEventListener("keydown", step);
  }, [split]);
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
  const created =
    filters.createdPeriod === "custom"
      ? `${filters.createdFrom || "Any time"} to ${filters.createdTo || "now"}`
      : datePeriodLabels[filters.createdPeriod];
  // Everything that makes this list differ from the open findings.
  const projectInSidebar = useContext(VisibleSidebarProject) === projectId;
  const chips: FilterChip[] = [
    ...(status !== "needs_review"
      ? [
          {
            key: "status",
            text: statusLabels[status],
            name: `Stop showing ${statusLabels[status].toLowerCase()}`,
            off: () => showStatus("needs_review"),
          },
        ]
      : []),
    ...(search
      ? [
          {
            key: "search",
            text: `“${search}”`,
            name: `Clear search: ${search}`,
            off: () => setSearch(""),
          },
        ]
      : []),
    ...(projectId
      ? [
          {
            key: "project",
            text: projectName,
            name: `Remove project filter: ${projectName}`,
            off: () => {
              setProjectId("");
              setPage(1);
            },
          },
        ]
      : []),
    ...(hasDate
      ? [
          {
            key: "created",
            text: `Created: ${created}`,
            name: `Remove Created: ${created} filter`,
            off: () =>
              changeFilters({
                ...filters,
                createdPeriod: "all",
                createdFrom: undefined,
                createdTo: undefined,
              }),
          },
        ]
      : []),
    ...active.map(([key, value]) => ({
      key,
      text: filterLabel(key, value),
      name:
        typeof value === "boolean"
          ? `Remove ${filterLabel(key, value).toLowerCase()} filter`
          : `Remove ${key} filter: ${filterLabel(key, value)}`,
      off: () =>
        changeFilters({
          ...filters,
          [key]: typeof value === "boolean" ? false : "",
        }),
    })),
    ...(sort !== "default"
      ? [
          {
            key: "sort",
            text: sortLabels[sort],
            name: `Remove sort: ${sortLabels[sort]}`,
            off: () => changeSort("default"),
          },
        ]
      : []),
  ];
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
    if (completed) changed?.();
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
      changed?.();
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
      // The list stays beside the finding, so it won't take the window along.
      close();
      window.location.hash = findingHref(item.findingId);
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
      className="finding-inbox finding-queue"
      aria-label="Findings"
      data-inbox-ready={queue ? true : undefined}
    >
      {locationError ? (
        <div className="inbox-feedback" role="alert">
          <p>{locationError}</p>
          <Button
            onClick={() => {
              setLocationError("");
              // Also when the filters are the usual ones already.
              edited.current = true;
              clear();
            }}
          >
            Reset view
          </Button>
        </div>
      ) : null}
      <header className="page-top">
        <h1>
          Findings
          {selectedWorkspace && !selectedWorkspace.current ? (
            <span className="finding-inbox-owner">
              {workspaceLabel(selectedWorkspace)}
            </span>
          ) : null}
        </h1>
        {projectInSidebar && projectId ? (
          <ControlTooltip
            label={`Remove project filter: ${projectName}`}
            portal
          >
            <ArcButton
              size="sm"
              variant="ghost"
              iconOnly
              className="clear-project"
              aria-label={`Remove project filter: ${projectName}`}
              onClick={() => {
                setProjectId("");
                setPage(1);
              }}
            >
              <CloseIcon />
            </ArcButton>
          </ControlTooltip>
        ) : null}
        {selecting ? (
          <>
            <ArcButton
              size="sm"
              variant="ghost"
              disabled={
                busy || !items.length || withPage.length > FINDINGS_PAGE
              }
              onClick={() =>
                setSelected(
                  pageSelected
                    ? selected.filter((id) => !pageIds.includes(id))
                    : withPage,
                )
              }
            >
              {pageSelected ? "Deselect page" : "Select page"}
            </ArcButton>
            <ArcButton
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => {
                setSelecting(false);
                setSelected([]);
              }}
            >
              Done
            </ArcButton>
          </>
        ) : null}
        <Menu>
          <ControlTooltip label="Filter" portal placement="below">
            <Menu.Trigger
              render={
                <Button
                  ref={filterTrigger}
                  variant="ghost"
                  shape="square"
                  className="frame-action"
                  data-unread={unread ? true : undefined}
                  aria-label={
                    unread
                      ? `Filter and view, ${unread} unread ${unread === 1 ? "notification" : "notifications"}`
                      : "Filter and view"
                  }
                  disabled={busy}
                  icon={<FilterIcon size={17} />}
                />
              }
            />
          </ControlTooltip>
          <Menu.Content align="end" className="finding-filter-menu">
            <Menu.Group>
              <Menu.Label>Show</Menu.Label>
              <Menu.RadioGroup
                value={status}
                onValueChange={(value) => showStatus(value as Status)}
              >
                {(["needs_review", "mine", "reviewed", "snoozed"] as const).map(
                  (key) => (
                    <Menu.RadioItem key={key} value={key}>
                      {statusLabels[key]}
                    </Menu.RadioItem>
                  ),
                )}
              </Menu.RadioGroup>
            </Menu.Group>
            <Menu.Separator />
            {readOnly ? null : (
              <Menu.CheckItem
                checked={filters.unreadOnly}
                onCheckedChange={(unreadOnly) =>
                  changeFilters({ ...filters, unreadOnly })
                }
              >
                Unread only
              </Menu.CheckItem>
            )}
            <Menu.Sub
              label="Severity"
              value={
                severityLabels[filters.severity as keyof typeof severityLabels]
              }
            >
              <Menu.RadioGroup
                value={filters.severity}
                onValueChange={(value) =>
                  changeFilters({ ...filters, severity: String(value) })
                }
              >
                {Object.entries(severityLabels).map(([value, label]) => (
                  <Menu.RadioItem key={value} value={value}>
                    {label}
                  </Menu.RadioItem>
                ))}
              </Menu.RadioGroup>
            </Menu.Sub>
            <Menu.Sub label="Sort" value={sortLabels[sort]}>
              <Menu.RadioGroup
                value={sort}
                onValueChange={(value) =>
                  changeSort(value as FindingViewQuery["sort"])
                }
              >
                {Object.entries(sortLabels).map(([value, label]) => (
                  <Menu.RadioItem key={value} value={value}>
                    {label}
                  </Menu.RadioItem>
                ))}
              </Menu.RadioGroup>
            </Menu.Sub>
            <Menu.Item
              onClick={() =>
                openFromMenu({
                  kind: "filters",
                  draft: { ...filters },
                  project: projectId,
                })
              }
            >
              More filters…
            </Menu.Item>
            <Menu.Separator />
            <Menu.Item
              disabled={!workspaceOwner}
              onClick={() => views.current?.list(filterTrigger.current)}
            >
              Saved views…
            </Menu.Item>
            {chips.length && !readOnly ? (
              <Menu.Item
                onClick={() => views.current?.save(filterTrigger.current)}
              >
                Save this view…
              </Menu.Item>
            ) : null}
            {chips.length ? (
              <Menu.Item onClick={() => views.current?.copyLink()}>
                Copy view link
              </Menu.Item>
            ) : null}
            <Menu.Separator />
            {readOnly ? null : (
              <Menu.Item
                onClick={() => {
                  setSelecting(true);
                  setSelected([]);
                }}
              >
                Select findings
              </Menu.Item>
            )}
            <Menu.Item
              disabled={exporting || !queue?.total}
              onClick={() => void exportCsv()}
            >
              {exporting ? "Exporting…" : "Export CSV"}
            </Menu.Item>
            <Menu.Item onClick={() => openFromMenu({ kind: "notifications" })}>
              Notifications
              {unread ? (
                <span className="arc-item-value">
                  <Readout value={unread} />
                </span>
              ) : null}
            </Menu.Item>
            {selectedWorkspace ? (
              <>
                <Menu.Separator />
                {workspaces.length > 1 ? (
                  <Menu.Sub
                    label="Findings of"
                    value={workspaceLabel(selectedWorkspace)}
                  >
                    <Menu.RadioGroup
                      value={workspaceOwner}
                      onValueChange={(value) =>
                        changeWorkspace(String(value || ""))
                      }
                    >
                      {workspaces.map((w) => (
                        <Menu.RadioItem key={w.owner} value={w.owner}>
                          <span className="arc-item-text">
                            {workspaceLabel(w)}
                          </span>
                          <span className="arc-item-value">
                            {roleLabel[w.role]}
                          </span>
                        </Menu.RadioItem>
                      ))}
                    </Menu.RadioGroup>
                  </Menu.Sub>
                ) : null}
                <Menu.Item onClick={() => setSettings(true)}>
                  Queue settings
                </Menu.Item>
              </>
            ) : null}
          </Menu.Content>
        </Menu>
      </header>
      <FindingViews
        key={workspaceOwner}
        ref={views}
        request={request}
        workspaceOwner={workspaceOwner}
        readOnly={readOnly}
        query={viewQuery}
        apply={applyView}
        say={(message, failed) =>
          setMutation({ state: "settled", message, failed: Number(!!failed) })
        }
      />
      <FilterChips
        chips={
          projectInSidebar
            ? chips.filter((chip) => chip.key !== "project")
            : chips
        }
        clear={clear}
      />
      <div
        className="finding-inbox-list"
        aria-busy={loading || undefined}
        ref={rows}
      >
        {restartNotice ? (
          <div className="finding-inbox-empty">{restartNotice}</div>
        ) : null}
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
        {!queue && !error && !locationError ? <FindingRowsPlaceholder /> : null}
        {workspaceOwner ? (
          <FindingList
            key={workspaceOwner}
            items={items}
            workflow={queue?.workflow || []}
            selected={split ? undefined : cursor}
            onSelect={(item) => setCursor(item.id)}
            open={openId}
            unreadMarks={!readOnly}
            onOpen={(item, event) => {
              // Remembered before the page changes, for the way back.
              selectedRow.current = item.id;
              if (!split || event.metaKey || event.ctrlKey || event.shiftKey)
                return;
              saveView.current?.();
              if (!openId) return;
              // One entry in the history for them all, so Back is the list.
              event.preventDefault();
              if (openId !== item.id)
                window.location.replace(findingHref(item.id));
            }}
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
                      disabled={
                        busy ||
                        (selected.length >= FINDINGS_PAGE &&
                          !selected.includes(item.id))
                      }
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
        {queue && !items.length && !loading && !error ? (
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
                action={
                  status === "needs_review" ? undefined : (
                    <Button onClick={() => showStatus("needs_review")}>
                      Show open findings
                    </Button>
                  )
                }
                title={
                  status === "snoozed"
                    ? "No snoozed findings."
                    : status === "reviewed"
                      ? "No done findings yet."
                      : status === "mine"
                        ? "No open findings are assigned to you."
                        : hasFindings
                          ? "Nothing open"
                          : "No findings in this workspace."
                }
              >
                {status === "needs_review" && hasFindings
                  ? "New findings land here with the next run."
                  : null}
              </EmptyState>
            )}
          </div>
        ) : null}
        {queue && (page > 1 || queue.total > queue.pageSize) ? (
          <Pagination
            page={page}
            perPage={queue.pageSize}
            // A read row kept on this page no longer counts toward the
            // unread range. Keep Previous available without inventing a total.
            {...(queue.total > (page - 1) * queue.pageSize
              ? { totalCount: queue.total }
              : { hasNextPage: false })}
            setPage={(v) => {
              // A manual choice takes precedence over a pending detail.
              followed.current = openId;
              setPage(v);
              setSelected([]);
              if (split) rows.current?.scrollTo({ top: 0 });
            }}
            controls="simple"
          />
        ) : null}
      </div>
      {selecting && selected.length ? (
        <div
          className="finding-inbox-bulk"
          role="region"
          aria-label="Selected findings"
        >
          <span>
            <Readout value={selected.length} /> selected
          </span>
          <ArcButton
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={(e) => beginManage(selected, "assign", e)}
          >
            Assign
          </ArcButton>
          <ArcButton
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={(e) => beginManage(selected, "priority", e)}
          >
            Priority
          </ArcButton>
          <ArcButton
            size="sm"
            variant="primary"
            disabled={busy}
            onClick={() => void perform(selected, "read")}
          >
            {busy ? "Saving…" : "Mark read"}
          </ArcButton>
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
            description={bulk ? `${bulk.ids.length} selected` : undefined}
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
                      href={findingHref(panel.ids[0]!)}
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
                  {readOnly ? null : (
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
                  )}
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
                      {/* Its column is there read or not, so titles line up. */}
                      <span className="unread-column">
                        {!n.readAt ? (
                          <span
                            className="unread-dot"
                            role="img"
                            aria-label="Unread notification"
                          />
                        ) : null}
                      </span>
                      <span>
                        {n.kind === "snooze_due" ? "Snooze ended: " : ""}
                        {n.title}
                      </span>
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
                {hidden ? (
                  <p role="status" className="inbox-feedback">
                    {hidden === 1
                      ? "1 finding is no longer in this list."
                      : `${hidden} findings are no longer in this list.`}
                  </p>
                ) : null}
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
            readOnly={readOnly}
            saved={() => {
              refresh();
              changed?.();
              void loadWorkspaces();
            }}
          />
        </DeferredContent>
      ) : null}
    </section>
  );
}
