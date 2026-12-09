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
  type ReactNode,
} from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { Select } from "@cloudflare/kumo/components/select";
import { Checkbox } from "@cloudflare/kumo/components/checkbox";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { DropdownMenu } from "@cloudflare/kumo/components/dropdown";
import { Pagination } from "@cloudflare/kumo/components/pagination";
import {
  FilterIcon,
  NotificationsIcon,
  SearchIcon,
  SettingsIcon,
  UpDownIcon,
  CloseIcon as RemoveIcon,
} from "./icons.tsx";
import { FindingList } from "./finding-list.tsx";
import { DialogFrame, FilterTabs } from "./ui.tsx";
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
  | { kind: "filters"; draft: Filters }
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

const roleLabel: Record<FindingWorkspace["role"], string> = {
  owner: "Owner",
  admin: "Admin",
  member: "Member",
};

function workspaceLabel(workspace: FindingWorkspace) {
  return workspace.current ? "Personal workspace" : workspace.name;
}

function WorkspaceMark({ workspace }: { workspace: FindingWorkspace }) {
  return (
    <span className="finding-workspace-mark" aria-hidden="true">
      {workspaceLabel(workspace).trim().charAt(0).toUpperCase()}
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
}: {
  request: RequestFn;
  search: string;
  setSearch: (v: string) => void;
  projectId: string;
  setProjectId: (v: string) => void;
  empty: ReactNode;
  hasFindings: boolean;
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
    const read = () => {
      try {
        setLocationError("");
        const view = findingViewLocation(window.location.hash);
        if (view) {
          linkWorkspace.current = view.workspaceOwner || "";
          if (view.workspaceOwner) setWorkspaceOwner(view.workspaceOwner);
          applyView(view.query);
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
    const url = new URL(window.location.href);
    url.hash = viewHash;
    window.history.replaceState(null, "", url);
  }, [locationReady, locationError, viewHash, workspaceOwner]);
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
      void request<FindingQueue>("/api/findings/search", "POST", {
        ...listQuery(search, projectId, filters, sort, status, workspaceOwner),
        page,
        pageSize: 50,
      })
        .then((value) => {
          if (attempt === sequence.current) setQueue(value);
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
  ]);
  useEffect(() => {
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
      if (document.visibilityState === "visible") {
        setRevision((v) => v + 1);
        void loadNotifications().catch(() => undefined);
      }
    };
    const timer = window.setInterval(update, 30000);
    document.addEventListener("visibilitychange", update);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", update);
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
  const hasFilters = !!(search || projectId || active.length || hasDate);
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
      if (!item.readAt)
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
              <span className="finding-inbox-title-divider" aria-hidden="true">
                /
              </span>
              <DropdownMenu>
                <DropdownMenu.Trigger
                  render={
                    <Button
                      variant="ghost"
                      className="finding-workspace-trigger"
                      disabled={busy}
                    >
                      <WorkspaceMark workspace={selectedWorkspace} />
                      <span className="finding-workspace-name">
                        {workspaceLabel(selectedWorkspace)}
                      </span>
                      <UpDownIcon size={14} />
                    </Button>
                  }
                />
                <DropdownMenu.Content
                  align="start"
                  className="finding-workspace-menu"
                >
                  <DropdownMenu.RadioGroup
                    value={workspaceOwner}
                    onValueChange={(value) =>
                      changeWorkspace(String(value || ""))
                    }
                  >
                    {workspaces.map((w) => (
                      <DropdownMenu.RadioItem
                        key={w.owner}
                        value={w.owner}
                        icon={<WorkspaceMark workspace={w} />}
                      >
                        <span className="finding-workspace-name">
                          {workspaceLabel(w)}
                        </span>
                        <span className="finding-workspace-role">
                          {roleLabel[w.role]}
                        </span>
                        <DropdownMenu.RadioItemIndicator />
                      </DropdownMenu.RadioItem>
                    ))}
                  </DropdownMenu.RadioGroup>
                  <DropdownMenu.Separator />
                  <DropdownMenu.Item
                    icon={<SettingsIcon />}
                    onClick={() => setSettings(true)}
                  >
                    Queue settings
                  </DropdownMenu.Item>
                </DropdownMenu.Content>
              </DropdownMenu>
            </>
          ) : null}
        </div>
        <div className="finding-inbox-heading-actions">
          <Button
            variant="ghost"
            onClick={() => {
              setSelecting((v) => !v);
              setSelected([]);
            }}
            disabled={busy}
            aria-pressed={selecting}
          >
            {selecting ? "Done" : "Select"}
          </Button>
          <Button
            variant="ghost"
            disabled={busy || exporting || !queue?.total}
            onClick={() => void exportCsv()}
          >
            {exporting ? "Exporting…" : "Export CSV"}
          </Button>
          <Button
            disabled={busy}
            variant="ghost"
            icon={<NotificationsIcon />}
            aria-label={
              unread ? `Notifications, ${unread} unread` : "Notifications"
            }
            onClick={(e) => open({ kind: "notifications" }, e)}
          >
            Notifications
            {unread ? (
              <span className="finding-inbox-count" aria-hidden="true">
                {unread}
              </span>
            ) : null}
          </Button>
        </div>
      </header>
      <div className="finding-inbox-toolbar">
        <div className="search-field">
          <SearchIcon />
          <Input
            aria-label="Search findings"
            maxLength={200}
            type="search"
            placeholder="Search findings"
            value={search}
            onValueChange={setSearch}
          />
        </div>
        <div className="finding-inbox-controls">
          <Select
            aria-label="Filter by project"
            placeholder="All projects"
            value={projectId || null}
            items={{
              "": "All projects",
              ...Object.fromEntries(
                (queue?.projects || []).map((p) => [p.id, p.name]),
              ),
            }}
            onValueChange={(v) => {
              setProjectId(String(v || ""));
              setPage(1);
            }}
          />
          <Button
            variant="secondary"
            onClick={(e) => open({ kind: "filters", draft: { ...filters } }, e)}
            disabled={busy}
            icon={<FilterIcon />}
          >
            Filters
            {active.length + Number(hasDate)
              ? ` (${active.length + Number(hasDate)})`
              : ""}
          </Button>
          <Select
            aria-label="Sort findings"
            value={sort}
            items={{
              default: "Default order",
              newest: "Newest first",
              oldest: "Oldest first",
              severity: "Highest severity",
              priority: "Highest priority",
            }}
            onValueChange={(value) => {
              setSort(value as FindingViewQuery["sort"]);
              setPage(1);
              setSelected([]);
            }}
          />
          <FindingViews
            key={workspaceOwner}
            request={request}
            workspaceOwner={workspaceOwner}
            query={viewQuery}
            filtered={
              hasFilters || sort !== "default" || status !== "needs_review"
            }
            apply={applyView}
          />
        </div>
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
            {status === key && queue ? <span>{queue.total}</span> : null}
          </>,
        ])}
        onChange={(next) => {
          setStatus(next);
          setPage(1);
          setSelected([]);
        }}
      >
        {selecting ? (
          <Button
            variant="ghost"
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
        ) : null}
      </FilterTabs>
      {active.length || hasDate ? (
        <div className="finding-inbox-active">
          {hasDate ? (
            <Button
              variant="secondary"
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
              <RemoveIcon />
            </Button>
          ) : null}
          {active.map(([key, value]) => (
            <Button
              key={key}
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
              <RemoveIcon />
            </Button>
          ))}
          <Button variant="ghost" onClick={clear}>
            Clear filters
          </Button>
        </div>
      ) : null}
      {error ? (
        <div role="alert" className="inbox-feedback">
          <p>{error}</p>
          <Button
            variant="secondary"
            onClick={() => {
              setError("");
              refresh();
              void loadWorkspaces();
            }}
          >
            Retry findings
          </Button>
        </div>
      ) : null}
      {mutation.state === "settled" && !panel ? (
        <p
          role={mutation.failed ? "alert" : "status"}
          className="inbox-feedback"
        >
          {mutation.message}
        </p>
      ) : null}
      {loading ? (
        <p role="status" className="inbox-loading">
          {queue ? "Updating findings…" : "Loading findings…"}
        </p>
      ) : null}
      {!queue && !loading && !error ? (
        <p role="status">Loading findings…</p>
      ) : null}
      {workspaceOwner ? (
        <FindingList
          key={workspaceOwner}
          items={queue?.items || []}
          workflow={queue?.workflow || []}
          assignees={assignees}
          expanded={hasFilters}
          actions={{
            disabled: busy,
            assign: (item, e) => beginManage([item.id], "assign", e),
            manage: (item, e) => beginManage([item.id], "manage", e),
            markFixed: selectedWorkspace?.current ? markFixed : undefined,
          }}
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
            <>
              <p>No findings match these filters.</p>
              <Button variant="secondary" onClick={clear}>
                Clear search and filters
              </Button>
            </>
          ) : status === "snoozed" ? (
            <p>No snoozed findings.</p>
          ) : status === "reviewed" ? (
            <p>No done findings yet.</p>
          ) : status === "mine" ? (
            <p>No open findings are assigned to you.</p>
          ) : hasFindings ? (
            <h2>No findings to review.</h2>
          ) : selectedWorkspace?.current ? (
            empty
          ) : (
            <p>No findings in this workspace.</p>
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
                      setPanel({ ...panel, draft: { ...noFilters } })
                    }
                  >
                    Reset
                  </Button>
                  <Button
                    disabled={
                      !findingDateInputSchema.safeParse(panel.draft).success
                    }
                    onClick={() => {
                      changeFilters(panel.draft);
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
                    <a
                      className="fix-review-link"
                      href={`#finding/${panel.ids[0]}`}
                      aria-disabled={busy || undefined}
                      onClick={(event) => {
                        if (busy) event.preventDefault();
                        else close();
                      }}
                    >
                      Open full report
                    </a>
                  ) : null}
                  <Button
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
