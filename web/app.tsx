"use client";

import { runFinished } from "../src/run-transitions.ts";

import { HistoryProvider, PagedHistory, HistorySelect } from "./history.tsx";

import { AdvancedCommandDialog } from "./advanced-command.tsx";

import {
  DEFAULT_MODEL,
  MODEL_IDS,
  MODELS,
  type ModelId,
} from "../src/models.ts";
import { EXECUTION_IDS, EXECUTIONS, type Execution } from "../src/execution.ts";
import { useWorkspaceNavigation } from "./workspace-navigation.ts";
import { FindingContent } from "./finding-content.tsx";
import { FindingEvidence } from "./finding-evidence.tsx";
import { BugFeed, type BugFeedResult } from "./bug-feed.tsx";
import {
  Fragment,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
  type ReactElement,
} from "react";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Collapsible } from "@cloudflare/kumo/components/collapsible";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { DropdownMenu } from "@cloudflare/kumo/components/dropdown";
import { Empty } from "@cloudflare/kumo/components/empty";
import { Input } from "@cloudflare/kumo/components/input";
import { LayerCard } from "@cloudflare/kumo/components/layer-card";
import { Link } from "@cloudflare/kumo/components/link";
import { Loader, SkeletonLine } from "@cloudflare/kumo/components/loader";
import { Pagination } from "@cloudflare/kumo/components/pagination";
import { Select } from "@cloudflare/kumo/components/select";
import { Sidebar, useSidebar } from "@cloudflare/kumo/components/sidebar";
import { Table } from "@cloudflare/kumo/components/table";
import {
  IconBugOutline18 as BugIcon,
  IconChevronLeftOutline18 as CaretLeftIcon,
  IconClipboardOutline18 as ClipboardTextIcon,
  IconGear2Outline18 as GearIcon,
  IconLockOutline18 as KeyIcon,
  IconTasks2Outline18 as ListChecksIcon,
  IconMagnifierOutline18 as MagnifyingGlassIcon,
  IconPlusOutline18 as PlusIcon,
  IconTargetOutline18 as RobotIcon,
  IconShieldCheckOutline18 as ShieldCheckIcon,
  IconHandOutline18 as StopIcon,
  IconSlidersOutline18 as WrenchIcon,
  IconPen3Outline18 as EditIcon,
} from "nucleo-ui-essential-outline-18";
import { regressionOutcome } from "../src/regression-result.ts";
import { RunDiagnosticsView } from "./run-diagnostics.tsx";
import {
  runLimits,
  hasCompleteRunCost,
  hasFixedRunBudget,
} from "../src/run-limits.ts";
import { scheduledRunLimit } from "../src/schedule-limits.ts";
import type {
  Activity,
  Agent,
  ContractExpectation,
  Evidence,
  Finding,
  Run,
} from "../src/domain.ts";
import type { Confirmation } from "./dialogs.tsx";
import type { EditorState } from "./editor.tsx";
import {
  confirmedFindingCounts,
  describeEvidence,
  date,
  dollars,
  navigate,
  routeFromLocation,
  terminalRun,
  weekDays,
  type Detail,
  type CostReport,
  type FindingQueue,
  type FindingQueueDetail,
  type FindingQueueHistoryItem,
  type FindingWorkspace,
  type RequestFn,
  type Route,
  type RunSummary,
  type State,
  type WebhookStatus,
} from "./model.ts";
import {
  EmptyState,
  LocalDate,
  DialogFrame,
  ControlTooltip,
  StatusBadge,
  RunButton,
  useInertBackground,
  type RunStartPhase,
  type RunStartProgress,
} from "./ui.tsx";

import { QuickStart } from "./quickstart.tsx";

import { DeferredContent } from "./deferred.tsx";

const Checkbox = lazy(() =>
  import("@cloudflare/kumo/components/checkbox").then((module) => ({
    default: module.Checkbox,
  })),
);
const Tabs = lazy(() =>
  import("@cloudflare/kumo/components/tabs").then((module) => ({
    default: module.Tabs,
  })),
);
const UsagePage = lazy(() =>
  import("./usage.tsx").then((module) => ({ default: module.UsagePage })),
);
const Reviews = lazy(() =>
  import("./reviews.tsx").then((module) => ({ default: module.Reviews })),
);
const Repairs = lazy(() =>
  import("./repairs.tsx").then((module) => ({ default: module.Repairs })),
);
const RegressionSettingsDialog = lazy(() =>
  import("./regression-tests.tsx").then((module) => ({
    default: module.RegressionSettingsDialog,
  })),
);
const TraceView = lazy(() =>
  import("./trace.tsx").then((module) => ({ default: module.TraceView })),
);
const BillingDialog = lazy(() =>
  import("./dialogs.tsx").then((module) => ({ default: module.BillingDialog })),
);
const ConfirmDialog = lazy(() =>
  import("./dialogs.tsx").then((module) => ({ default: module.ConfirmDialog })),
);
const ContinueRunDialog = lazy(() =>
  import("./dialogs.tsx").then((module) => ({
    default: module.ContinueRunDialog,
  })),
);
const OpenAISettingsDialog = lazy(() =>
  import("./dialogs.tsx").then((module) => ({
    default: module.OpenAISettingsDialog,
  })),
);
const PreflightDialog = lazy(() =>
  import("./dialogs.tsx").then((module) => ({
    default: module.PreflightDialog,
  })),
);
const TokenDialog = lazy(() =>
  import("./dialogs.tsx").then((module) => ({ default: module.TokenDialog })),
);
const WorkspaceDialog = lazy(() =>
  import("./dialogs.tsx").then((module) => ({
    default: module.WorkspaceDialog,
  })),
);
const ConnectionsDialog = lazy(() =>
  import("./chat-settings.tsx").then((module) => ({
    default: module.ConnectionsDialog,
  })),
);
const DeploymentDialog = lazy(() =>
  import("./chat-settings.tsx").then((module) => ({
    default: module.DeploymentDialog,
  })),
);
const EditorDialog = lazy(() =>
  import("./editor.tsx").then((module) => ({ default: module.EditorDialog })),
);
const AgentConnectionDialog = lazy(() =>
  import("./agent-connection.tsx").then((module) => ({
    default: module.AgentConnectionDialog,
  })),
);
const LinearFindingDialog = lazy(() =>
  import("./linear.tsx").then((module) => ({
    default: module.LinearFindingDialog,
  })),
);
const FindingQueueSettingsDialog = lazy(() =>
  import("./finding-queue-settings.tsx").then((module) => ({
    default: module.FindingQueueSettingsDialog,
  })),
);

const navigationItems = [
  { path: "feed", label: "Fixes", icon: BugIcon },
  { path: "agents", label: "Agents", icon: RobotIcon },
] as const;

type DialogName =
  | "command"
  | "workspace"
  | "tokens"
  | "openai"
  | "billing"
  | "integrations"
  | "deployment"
  | "connections";

export function Dashboard({
  accountAction,
  initialState,
  initialError,
  initialFeed,
}: {
  accountAction?: ReactElement;
  initialState?: State;
  initialError?: string;
  initialFeed?: BugFeedResult;
}) {
  const [state, setState] = useState<State | undefined>(initialState);
  const [detail, setDetail] = useState<Detail>();
  const [queueFinding, setQueueFinding] = useState<FindingQueueDetail>();
  const [route, setRoute] = useState<Route>({ name: "feed" });
  const routeRef = useRef(route);
  routeRef.current = route;
  const [notice, setNoticeState] = useState({
    message: initialError || "",
    variant: "error" as "error" | "default",
  });
  const setNotice = useCallback(
    (message: string) => setNoticeState({ message, variant: "error" }),
    [],
  );
  const notify = (message: string) =>
    setNoticeState({ message, variant: "default" });
  const [search, setSearch] = useState("");
  const [projectFilter, setProjectFilter] = useState("");
  const [runPage, setRunPage] = useState(1);
  const [runTab, setRunTab] = useState("overview");
  const { rememberRoute, returnFindingId, returnDisclosures } =
    useWorkspaceNavigation(
      route,
      Boolean(
        state &&
        (route.name === "run"
          ? detail?.run.id === route.id
          : route.name === "finding"
            ? queueFinding?.finding.id === route.id
            : true),
      ),
      runTab,
    );
  const [regressionEditorId, setRegressionEditorId] = useState<string>();
  const [editor, setEditor] = useState<EditorState>();
  const [dialog, setDialog] = useState<DialogName>();
  useEffect(() => {
    const open = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        if (document.querySelector('[role="dialog"], [role="alertdialog"]'))
          return;
        event.preventDefault();
        setDialog("command");
      }
    };
    document.addEventListener("keydown", open);
    return () => document.removeEventListener("keydown", open);
  }, []);
  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.has("billing")) {
      setDialog("billing");
      url.searchParams.delete("billing");
      url.hash = "usage";
      window.history.replaceState(null, "", url);
    }
  }, []);
  const [alertAgentId, setAlertAgentId] = useState<string>();
  const closeConnections = () => {
    setDialog(undefined);
    setAlertAgentId(undefined);
  };
  const [deploymentAgentId, setDeploymentAgentId] = useState<string>();
  const [resumeLinearFindingId, setResumeLinearFindingId] = useState<string>();
  const [preflightAgent, setPreflightAgent] = useState("");
  const preflightRef = useRef("");
  const [startPhase, setStartPhase] = useState<RunStartPhase>("checking");
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const loading = useRef<Promise<void> | undefined>(undefined);
  const csrf = useRef<string | undefined>(initialState?.csrf);
  const stateRevision = useRef<string | undefined>(initialState?.revision);
  const initialRead = useRef(Boolean(initialState || initialError));
  const runRevision = useRef<{ id: string; value: string } | undefined>(
    undefined,
  );
  const queueFindingRef = useRef<FindingQueueDetail | undefined>(undefined);
  const acceptedInvite = useRef("");
  const queueFindingUpdatedAt = useRef(0);

  const request = useCallback<RequestFn>(
    async <T,>(
      path: string,
      method = "GET",
      data?: unknown,
      headers?: Record<string, string>,
    ) => {
      const response = await fetch(path, {
        method,
        headers: {
          "Content-Type": "application/json",
          ...(csrf.current ? { "X-Lux-Csrf": csrf.current } : {}),
          ...headers,
        },
        body: data === undefined ? undefined : JSON.stringify(data),
      });
      const result = (await response.json()) as T & { error?: string };
      if (!response.ok) throw new Error(result.error || "Request failed.");
      return result;
    },
    [],
  );

  const refresh = useCallback(
    (forceQueueFinding = false, stateOnly = false, ifChanged = false) => {
      // Writes need a fresh read after an older poll has completed.
      const next = (loading.current || Promise.resolve()).then(async () => {
        try {
          const revision = ifChanged ? stateRevision.current : undefined;
          const next = await request<
            State | { revision: string; unchanged: true }
          >(
            revision === undefined
              ? "/api/state"
              : `/api/state?revision=${encodeURIComponent(revision)}`,
          );
          if (!("unchanged" in next)) {
            stateRevision.current = next.revision;
            csrf.current = next.csrf;
            if (route.name === "agent" && !stateOnly) {
              const agent = await request<Agent>(`/api/agents/${route.id}`);
              const project = await request<State["projects"][number]>(
                `/api/projects/${agent.projectId}`,
              );
              if (routeRef.current !== route) return;
              next.agents = [
                ...next.agents.filter((item) => item.id !== agent.id),
                agent,
              ];
              next.projects = [
                ...next.projects.filter((item) => item.id !== project.id),
                project,
              ];
            }
            // oxlint-disable-next-line promise/no-callback-in-promise -- This updates React state after the serialized request.
            setState(next);
          }
          if (stateOnly || routeRef.current !== route) return;
          if (route.name === "finding") {
            setDetail(undefined);
            if (
              forceQueueFinding ||
              !queueFindingRef.current ||
              queueFindingRef.current.finding.id !== route.id ||
              Date.now() - queueFindingUpdatedAt.current >= 30000
            ) {
              const value = await request<FindingQueueDetail>(
                `/api/findings/${route.id}/queue`,
              );
              if (routeRef.current !== route) return;
              queueFindingRef.current = value;
              setQueueFinding(value);
              queueFindingUpdatedAt.current = Date.now();
            }
          } else {
            queueFindingRef.current = undefined;
            setQueueFinding(undefined);
            queueFindingUpdatedAt.current = 0;
            if (route.name === "run") {
              const version = await request<{ revision: string }>(
                `/api/runs/${route.id}/revision`,
              );
              const nextDetail = await request<Detail>(`/api/runs/${route.id}`);
              if (routeRef.current !== route) return;
              runRevision.current = { id: route.id, value: version.revision };
              setDetail(nextDetail);
            } else {
              runRevision.current = undefined;
              setDetail(undefined);
            }
          }
        } catch (cause) {
          setNotice(
            cause instanceof Error ? cause.message : "Cannot reach Lux.",
          );
        }
      });
      loading.current = next;
      return next.finally(() => {
        if (loading.current === next) loading.current = undefined;
      });
    },
    [request, route],
  );

  useEffect(() => {
    const token = new URLSearchParams(window.location.search).get(
      "findingInvite",
    );
    if (!token || !state?.csrf || acceptedInvite.current === token) return;
    acceptedInvite.current = token;
    void request<{ joined: boolean; workspaceOwner: string }>(
      "/api/findings/team/invites/accept",
      "POST",
      { token },
    )
      .then((result) => {
        localStorage.setItem("lux-finding-workspace", result.workspaceOwner);
        window.history.replaceState(
          null,
          "",
          `${window.location.pathname}#findings`,
        );
        window.dispatchEvent(new Event("lux:finding-workspace"));
        notify("You joined the finding queue.");
        navigate("findings");
      })
      .catch((cause) => {
        acceptedInvite.current = "";
        setNotice(
          cause instanceof Error
            ? cause.message
            : "Could not accept invitation.",
        );
      });
  }, [request, state?.csrf]);

  useEffect(() => {
    const notification = new URLSearchParams(window.location.search).get(
      "notification",
    );
    if (notification) {
      setAlertAgentId(
        window.location.hash.match(/^#agent\/([0-9a-f-]{36})$/i)?.[1],
      );
      setDialog("integrations");
      if (notification === "connected")
        notify("Channel connected. Check its test message.");
      else if (notification === "unverified")
        setNotice(
          "Channel connected, but the test message did not arrive. Send a new test in Connections.",
        );
      else if (notification === "cancelled")
        setNotice("Channel connection was cancelled.");
      else setNotice("Could not connect the channel. Try again.");
      window.history.replaceState(
        null,
        "",
        window.location.pathname + window.location.hash,
      );
    }
    const callbackParams = new URLSearchParams(window.location.search);
    if (callbackParams.get("linear") === "connected") {
      const findingId = callbackParams.get("findingId");
      if (findingId) setResumeLinearFindingId(findingId);
      else setDialog("integrations");
      notify("Linear connected.");
      window.history.replaceState(
        null,
        "",
        window.location.pathname + window.location.hash,
      );
    }
    if (callbackParams.get("github") === "connected") {
      const agentId = callbackParams.get("agentId");
      if (agentId) setDeploymentAgentId(agentId);
      setDialog(agentId ? "deployment" : "integrations");
      notify("GitHub connected. Review the deployment rule.");
      window.history.replaceState(
        null,
        "",
        window.location.pathname + window.location.hash,
      );
    }
    const syncRoute = () => {
      if (
        window.location.hash &&
        window.location.pathname.startsWith("/reviews")
      )
        window.history.replaceState(
          null,
          "",
          "/" + window.location.search + window.location.hash,
        );
      const next = routeFromLocation(window.location);
      const saved = rememberRoute(next);
      setRoute((previous) =>
        JSON.stringify(previous) === JSON.stringify(next) ? previous : next,
      );
      setRunPage(1);
      setRunTab(saved?.tab || "overview");
    };
    if (!window.location.hash && window.location.pathname === "/")
      window.location.hash = "feed";
    const syncPathRoute = () => {
      if (!window.location.hash) syncRoute();
    };
    syncRoute();
    window.addEventListener("hashchange", syncRoute);
    window.addEventListener("popstate", syncPathRoute);
    return () => {
      window.removeEventListener("hashchange", syncRoute);
      window.removeEventListener("popstate", syncPathRoute);
    };
  }, []);

  useEffect(() => {
    if (initialRead.current) {
      initialRead.current = false;
      return;
    }
    void refresh(false, false, false);
  }, [refresh]);

  useEffect(() => {
    const poll = () => {
      if (document.visibilityState === "visible" && !loading.current)
        void refresh(false, route.name !== "finding", true);
    };
    const interval = window.setInterval(poll, 30000);
    const visible = () => {
      if (document.visibilityState === "visible" && !loading.current)
        void refresh(false, !["finding", "run"].includes(route.name), false);
    };
    document.addEventListener("visibilitychange", visible);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [refresh, route.name]);

  useEffect(() => {
    if (
      route.name !== "run" ||
      detail?.run.id !== route.id ||
      (terminalRun(detail.run.state) &&
        !detail.evidence.length &&
        !detail.resources.some((resource) => resource.state !== "complete") &&
        (!detail.worker || detail.worker.state === "retired"))
    )
      return;
    let cancelled = false;
    let polling = false;
    const poll = async () => {
      if (
        cancelled ||
        document.visibilityState !== "visible" ||
        loading.current ||
        polling
      )
        return;
      polling = true;
      try {
        const version = await request<{ revision: string; state: string }>(
          `/api/runs/${route.id}/revision`,
        );
        if (cancelled || runRevision.current?.id !== route.id) return;
        if (version.revision !== runRevision.current.value) {
          const updated = await request<Detail>(`/api/runs/${route.id}`);
          if (cancelled) return;
          runRevision.current = { id: route.id, value: version.revision };
          setDetail(updated);
        }
      } catch (cause) {
        if (!cancelled)
          setNotice(
            cause instanceof Error ? cause.message : "Cannot reach Lux.",
          );
      } finally {
        polling = false;
      }
    };
    const interval = window.setInterval(
      () => void poll(),
      terminalRun(detail.run.state) ? 15000 : 5000,
    );
    const visible = () => {
      if (document.visibilityState === "visible") void poll();
    };
    document.addEventListener("visibilitychange", visible);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [request, route, detail, setNotice]);

  const confirmChoice = useCallback(
    (
      title: string,
      description: string,
      action = "Continue",
      destructive = false,
    ) =>
      new Promise<boolean>((resolve) =>
        setConfirmation({ title, description, action, destructive, resolve }),
      ),
    [],
  );
  const closeConfirmation = (confirmed: boolean) => {
    confirmation?.resolve(confirmed);
    setConfirmation(undefined);
  };
  const act = useCallback(
    async (action: () => Promise<void>) => {
      setNotice("");
      try {
        await action();
        await refresh();
      } catch (cause) {
        setNotice(cause instanceof Error ? cause.message : "Action failed.");
      }
    },
    [refresh],
  );
  const openEditor = (next: EditorState) => {
    void openEditorWithSettings(next);
  };
  const openEditorWithSettings = async (next: EditorState) => {
    if (state?.bounded && next.id) {
      try {
        const agent = await request<Agent>(`/api/agents/${next.id}`);
        const project = await request<State["projects"][number]>(
          `/api/projects/${agent.projectId}`,
        );
        setState((current) =>
          current
            ? {
                ...current,
                agents: [
                  ...current.agents.filter((a) => a.id !== agent.id),
                  agent,
                ],
                projects: [
                  ...current.projects.filter((p) => p.id !== project.id),
                  project,
                ],
              }
            : current,
        );
        if (agent.regression || agent.nativeRegression)
          return setRegressionEditorId(agent.id);
        return setEditor(next);
      } catch (cause) {
        return setNotice(
          cause instanceof Error ? cause.message : "Cannot load agent.",
        );
      }
    }
    if (!state) return setNotice("Wait for workspace settings to load.");
    if (next.type === "credential" && !state.projects.length)
      return setNotice("Add a project first.");
    if (next.type === "agent" && !state.projects.length)
      return setEditor({ type: "setup" });
    if (next.id && !state.agents.some((agent) => agent.id === next.id))
      return setNotice("This agent is no longer available. Reload the page.");
    if (
      next.rerun &&
      !state.projects.some((project) => project.id === next.rerun?.projectId)
    )
      return setNotice("This run’s project is no longer available.");
    const regression = state.agents.find(
      (agent) =>
        agent.id === next.id && (agent.regression || agent.nativeRegression),
    );
    if (regression) return setRegressionEditorId(regression.id);
    setEditor(next);
  };
  const start = (agentId: string) => {
    if (state?.hosted && !state.keyPresent)
      setDialog(state.prepaid ? "billing" : "openai");
    else if (!preflightRef.current) {
      preflightRef.current = agentId;
      setNotice("");
      setStartPhase("checking");
      setPreflightAgent(agentId);
    }
  };

  if (!state)
    return (
      <main className="boot-screen">
        {notice.message ? (
          <>
            <Banner title={notice.message} variant="error" />
            <Button
              onClick={() => {
                setNotice("");
                void refresh();
              }}
            >
              Try again
            </Button>
          </>
        ) : (
          <>
            <Loader />
            <p>Loading your Lux workspace…</p>
          </>
        )}
      </main>
    );

  const section =
    route.name === "run"
      ? "runs"
      : route.name === "finding"
        ? "findings"
        : route.name === "agent"
          ? "agents"
          : route.name;
  const page =
    route.name === "finding" && queueFinding
      ? { title: queueFinding.finding.title }
      : pageCopy(route, state, detail);
  const canCreate =
    ["agents", "runs", "findings", "feed"].includes(route.name) &&
    (!["findings", "feed"].includes(route.name) || state.findings.length > 0);
  const settings = workspaceSettingsActions(state, setDialog, openEditor);
  return (
    <HistoryProvider scope={state?.csrf || "loading"}>
      <Sidebar.Provider
        defaultOpen
        mobileBreakpoint={900}
        style={{ "--sidebar-width": "204px" } as React.CSSProperties}
      >
        <WorkspaceSidebar section={section}>
          <ControlTooltip label="Command" portal>
            <Sidebar.MenuButton
              icon={MagnifyingGlassIcon}
              aria-label="Command"
              onClick={() => setDialog("command")}
            >
              Command
            </Sidebar.MenuButton>
          </ControlTooltip>
          <WorkspaceSettings actions={settings} accountAction={accountAction} />
        </WorkspaceSidebar>
        <MobileNavigation
          command={() => setDialog("command")}
          section={section}
          actions={settings}
          accountAction={accountAction}
        />
        <main
          className={`app-main${route.name === "reviews" ? " review-page" : ""}${route.name === "feed" ? " fix-feed-page" : ""}`}
        >
          {["run", "finding", "agent"].includes(route.name) ? (
            <header className="app-header">
              {route.name === "run" ? (
                <BackLink href="#runs">All runs</BackLink>
              ) : route.name === "finding" ? (
                queueFinding ? (
                  <BackLink href={`#run/${queueFinding.finding.runId}`}>
                    Back to run
                  </BackLink>
                ) : (
                  <BackLink href="#feed">All fixes</BackLink>
                )
              ) : route.name === "agent" ? (
                <BackLink href="#agents">All agents</BackLink>
              ) : null}
            </header>
          ) : null}
          <div className="page-shell">
            {notice.message ? (
              <Banner
                id="notice"
                variant={notice.variant}
                title={notice.message}
              />
            ) : null}
            {route.name !== "reviews" && (
              <section className="page-top">
                <div>
                  <h1>{page.title}</h1>
                </div>
                {canCreate ? (
                  <Button
                    id="new-agent"
                    className="primary-action"
                    icon={<PlusIcon />}
                    onClick={() =>
                      openEditor({
                        type: state.projects.length ? "agent" : "setup",
                      })
                    }
                  >
                    Create agent
                  </Button>
                ) : null}
              </section>
            )}
            {route.name === "agents" ? (
              <QuickStart request={request} refresh={refresh} start={start} />
            ) : null}
            {(route.name === "agents" && state.agents.length > 0) ||
            (route.name === "runs" && state.runs.length > 0) ||
            route.name === "findings" ? (
              <div className="toolbar">
                <div className="search-field">
                  <MagnifyingGlassIcon />
                  <Input
                    aria-label="Search"
                    type="search"
                    value={search}
                    onValueChange={(value) => {
                      setSearch(value);
                      setRunPage(1);
                    }}
                    placeholder={`Search ${section}`}
                  />
                </div>
                {state.bounded ? (
                  <HistorySelect
                    kind="project"
                    request={request}
                    label="Filter by project"
                    value={projectFilter}
                    onChange={setProjectFilter}
                    optional
                    initialItems={Object.fromEntries(
                      state.projects.map((p) => [p.id, p.name]),
                    )}
                  />
                ) : (
                  <Select
                    aria-label="Filter by project"
                    value={projectFilter || null}
                    onValueChange={(value) => {
                      setProjectFilter(String(value ?? ""));
                      setRunPage(1);
                    }}
                    placeholder="All projects"
                    items={{
                      "": "All projects",
                      ...Object.fromEntries(
                        state.projects.map((project) => [
                          project.id,
                          project.name,
                        ]),
                      ),
                    }}
                  />
                )}
              </div>
            ) : null}
            <div id="content">
              <DeferredContent
                key={route.name}
                suspend={!["agents", "runs"].includes(route.name)}
              >
                {route.name === "usage" ? (
                  <UsagePage
                    state={state}
                    request={request}
                    manageCredits={() => setDialog("billing")}
                    manageLimits={() => setDialog("workspace")}
                  />
                ) : (
                  <WorkspaceView
                    route={route}
                    returnFindingId={returnFindingId}
                    returnDisclosures={returnDisclosures}
                    state={state}
                    initialFeed={
                      !search &&
                      !projectFilter &&
                      state.revision === initialState?.revision
                        ? initialFeed
                        : undefined
                    }
                    detail={detail}
                    queueFinding={queueFinding}
                    search={search}
                    projectFilter={projectFilter}
                    setProjectFilter={setProjectFilter}
                    runPage={runPage}
                    setRunPage={setRunPage}
                    runTab={runTab}
                    setRunTab={setRunTab}
                    request={request}
                    act={act}
                    refresh={refresh}
                    openEditor={openEditor}
                    start={start}
                    startProgress={
                      preflightAgent
                        ? { agentId: preflightAgent, phase: startPhase }
                        : undefined
                    }
                    notify={notify}
                    confirmChoice={confirmChoice}
                    openDeploymentConnection={(id) => {
                      void request<{
                        configured: boolean;
                        installations: { installation_id: number }[];
                      }>("/api/deployments/github")
                        .then((settings) => {
                          if (
                            settings.configured &&
                            !settings.installations.length
                          ) {
                            window.location.assign(
                              `/api/integrations/github/start?agentId=${encodeURIComponent(id)}`,
                            );
                          } else {
                            setDeploymentAgentId(id);
                            setDialog("deployment");
                          }
                        })
                        .catch((cause) =>
                          setNotice(
                            cause instanceof Error
                              ? cause.message
                              : "Could not load GitHub deployments.",
                          ),
                        );
                    }}
                    resumeLinearFindingId={resumeLinearFindingId}
                    clearResumeLinearFinding={() =>
                      setResumeLinearFindingId(undefined)
                    }
                  />
                )}
              </DeferredContent>
            </div>
          </div>
        </main>
        {regressionEditorId &&
        state.agents.find((agent) => agent.id === regressionEditorId) ? (
          <DeferredContent close={() => setRegressionEditorId(undefined)}>
            <RegressionSettingsDialog
              agent={state.agents.find(
                (agent) => agent.id === regressionEditorId,
              )!}
              request={request}
              refresh={refresh}
              close={() => setRegressionEditorId(undefined)}
            />
          </DeferredContent>
        ) : null}
        {editor ? (
          <DeferredContent close={() => setEditor(undefined)}>
            <EditorDialog
              key={`${editor.type}-${editor.id ?? "new"}-${editor.copy ? "copy" : editor.rerun ? "rerun" : "edit"}`}
              editor={editor}
              state={state}
              request={request}
              close={() => setEditor(undefined)}
              refresh={refresh}
              start={start}
              notify={notify}
              confirmChoice={confirmChoice}
              onCreated={(agentId) => {
                void request<WebhookStatus[]>("/api/account/webhooks")
                  .then((statuses) => {
                    if (
                      statuses.some(
                        (status) =>
                          (status.kind === "slack" ||
                            status.kind === "discord") &&
                          status.configured,
                      )
                    )
                      return;
                    setAlertAgentId(agentId);
                    setDialog("integrations");
                  })
                  .catch(() =>
                    setNotice(
                      "Agent saved. Open Connections to connect a channel.",
                    ),
                  );
              }}
            />
          </DeferredContent>
        ) : null}
        {dialog === "command" ? (
          <AdvancedCommandDialog
            request={request}
            refresh={refresh}
            close={() => setDialog(undefined)}
          />
        ) : null}
        {dialog === "workspace" ? (
          <DeferredContent close={() => setDialog(undefined)}>
            <WorkspaceDialog
              state={state}
              request={request}
              close={() => setDialog(undefined)}
              refresh={refresh}
              notify={notify}
              confirmChoice={confirmChoice}
            />
          </DeferredContent>
        ) : null}
        {dialog === "connections" ? (
          <DeferredContent close={() => setDialog(undefined)}>
            <AgentConnectionDialog
              request={request}
              prepaid={!!state?.prepaid}
              close={() => setDialog(undefined)}
            />
          </DeferredContent>
        ) : null}
        {dialog === "tokens" ? (
          <DeferredContent close={() => setDialog(undefined)}>
            <TokenDialog
              operator={state.operator}
              request={request}
              close={() => setDialog(undefined)}
            />
          </DeferredContent>
        ) : null}
        {dialog === "openai" ? (
          <DeferredContent close={() => setDialog(undefined)}>
            <OpenAISettingsDialog
              model={state.model}
              request={request}
              close={() => setDialog(undefined)}
              refresh={refresh}
            />
          </DeferredContent>
        ) : null}
        {dialog === "billing" ? (
          <DeferredContent close={() => setDialog(undefined)}>
            <BillingDialog
              request={request}
              close={() => setDialog(undefined)}
            />
          </DeferredContent>
        ) : null}
        {dialog === "integrations" ? (
          <DeferredContent close={closeConnections}>
            <ConnectionsDialog
              request={request}
              agents={state?.agents || []}
              projects={state?.projects || []}
              hosted={!!state?.hosted}
              close={closeConnections}
              notify={notify}
              agentId={alertAgentId}
            />
          </DeferredContent>
        ) : null}
        {dialog === "deployment" && deploymentAgentId ? (
          <DeferredContent close={() => setDialog(undefined)}>
            <DeploymentDialog
              request={request}
              agents={state?.agents || []}
              projects={state?.projects || []}
              agentId={deploymentAgentId}
              close={() => {
                setDialog(undefined);
                setDeploymentAgentId(undefined);
              }}
              notify={notify}
            />
          </DeferredContent>
        ) : null}
        {preflightAgent ? (
          <DeferredContent
            close={() => {
              preflightRef.current = "";
              setPreflightAgent("");
              setNotice("");
            }}
          >
            <PreflightDialog
              agentId={preflightAgent}
              prepaid={!!state.hosted && !!state.prepaid}
              onProgress={setStartPhase}
              request={request}
              close={() => {
                preflightRef.current = "";
                setPreflightAgent("");
                setNotice("");
              }}
            />
          </DeferredContent>
        ) : null}
        {confirmation ? (
          <DeferredContent close={() => closeConfirmation(false)}>
            <ConfirmDialog
              confirmation={confirmation}
              close={closeConfirmation}
            />
          </DeferredContent>
        ) : null}
      </Sidebar.Provider>
    </HistoryProvider>
  );
}

function pageCopy(route: Route, state: State, detail?: Detail) {
  if (route.name === "feed") return { title: "Fixes" };
  if (route.name === "finding")
    return {
      title:
        state.findings.find((finding) => finding.id === route.id)?.title ??
        "Finding",
    };
  if (route.name === "reviews") return { title: "Review queue" };
  if (route.name === "usage") return { title: "Usage and billing" };
  if (route.name === "findings")
    return {
      title: "Bugs",
    };
  if (route.name === "runs")
    return {
      title: "Runs",
    };
  if (route.name === "run")
    return {
      title: detail?.run.snapshot.agent.name ?? "Run",
    };
  if (route.name === "agent")
    return {
      title:
        state.agents.find((agent) => agent.id === route.id)?.name ?? "Agent",
    };
  return {
    title: "Agents",
  };
}

function WorkspaceSidebar({
  section,
  children,
}: {
  section: string;
  children: ReactNode;
}) {
  const { isMobile, setOpenMobile } = useSidebar();
  const go = (path: string) => {
    navigate(path);
    if (isMobile) setOpenMobile(false);
  };
  return (
    <Sidebar className="lux-sidebar">
      <Sidebar.Header>
        <Button
          variant="ghost"
          className="app-brand"
          aria-label="Lux home"
          onClick={() => go("feed")}
        >
          <img src="/logo.png" alt="" width={36} height={36} />
          <span className="app-brand-label">Lux</span>
        </Button>
      </Sidebar.Header>
      <Sidebar.Content>
        <Sidebar.Group>
          <Sidebar.Menu>
            {navigationItems.map((item) => (
              <Sidebar.MenuButton
                key={item.path}
                id={`${item.path}-nav`}
                icon={item.icon}
                active={section === item.path}
                tooltip={item.label}
                onClick={() => go(item.path)}
              >
                {item.label}
              </Sidebar.MenuButton>
            ))}
          </Sidebar.Menu>
        </Sidebar.Group>
      </Sidebar.Content>
      <Sidebar.Footer>
        <Sidebar.Menu>
          <Sidebar.MenuItem>
            <div className="workspace-actions">{children}</div>
          </Sidebar.MenuItem>
        </Sidebar.Menu>
        <ControlTooltip label="Toggle sidebar" portal>
          <Sidebar.Trigger />
        </ControlTooltip>
      </Sidebar.Footer>
    </Sidebar>
  );
}

type SettingsAction = {
  label: string;
  icon?: ReactNode;
  detail?: string;
  separator?: boolean;
  select: () => void;
};

function workspaceSettingsActions(
  state: State,
  setDialog: (name: DialogName) => void,
  openEditor: (editor: EditorState) => void,
): SettingsAction[] {
  return [
    ...(state.operator
      ? [
          {
            label: "Admin",
            icon: <ListChecksIcon />,
            select: () => {
              window.location.assign("/admin");
            },
          },
        ]
      : []),
    {
      label: "Run history",
      icon: <ListChecksIcon />,
      select: () => navigate("runs"),
    },
    {
      label: "All findings",
      icon: <BugIcon />,
      select: () => navigate("findings"),
    },
    {
      label: "Pull requests",
      icon: <ClipboardTextIcon />,
      select: () => navigate("reviews"),
    },
    {
      label: "Usage and billing",
      icon: <ListChecksIcon />,
      select: () => navigate("usage"),
    },
    {
      label: "Workspace",
      icon: <GearIcon />,
      select: () => setDialog("workspace"),
    },
    ...(state.hosted
      ? [
          {
            label: "Agent access",
            icon: <RobotIcon />,
            select: () => setDialog("connections"),
          },
          {
            label: "API tokens",
            icon: <ShieldCheckIcon />,
            select: () => setDialog("tokens"),
          },
          {
            label: "OpenAI key",
            icon: <KeyIcon />,
            select: () => setDialog("openai"),
          },
          {
            label: "Credentials",
            icon: <KeyIcon />,
            select: () => openEditor({ type: "credential" }),
          },
        ]
      : []),
    {
      label: "Connections",
      icon: <WrenchIcon />,
      select: () => setDialog("integrations"),
    },
    {
      label: "Add project",
      icon: <PlusIcon />,
      separator: true,
      select: () => openEditor({ type: "project" }),
    },
  ];
}

function MobileNavigation({
  command,
  section,
  actions,
  accountAction,
}: {
  section: string;
  command: () => void;
  actions: SettingsAction[];
  accountAction?: ReactElement;
}) {
  const [view, setView] = useState<"closed" | "main" | "settings">("closed");
  const root = useRef<HTMLElement>(null);
  useEffect(() => {
    if (view === "closed") return;
    const closeOutside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setView("closed");
    };
    const closeEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setView("closed");
    };
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("keydown", closeEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOutside);
      document.removeEventListener("keydown", closeEscape);
    };
  }, [view]);
  useEffect(() => setView("closed"), [section]);
  const go = (path: string) => {
    setView("closed");
    navigate(path);
  };
  const select = (action: SettingsAction) => {
    setView("closed");
    action.select();
  };
  return (
    <nav ref={root} className="mobile-menu" aria-label="Mobile navigation">
      <div
        className="mobile-menu-shell"
        data-view={view}
        style={
          {
            "--settings-count": actions.length + Number(Boolean(accountAction)),
            "--navigation-count": navigationItems.length + 1,
          } as React.CSSProperties
        }
      >
        <div
          id="mobile-menu-panel"
          className="mobile-menu-panel"
          aria-hidden={view === "closed"}
          inert={view === "closed"}
        >
          {view === "settings" ? (
            <>
              <button
                className="mobile-menu-row"
                type="button"
                onClick={() => setView("main")}
              >
                <CaretLeftIcon /> Back
              </button>
              <h2>Settings</h2>
              {actions.map((action) => (
                <button
                  className="mobile-menu-row"
                  key={action.label}
                  type="button"
                  onClick={() => select(action)}
                >
                  {action.icon}
                  <span>
                    {action.label}
                    {action.detail ? <small>{action.detail}</small> : null}
                  </span>
                </button>
              ))}
              {accountAction ? (
                <div className="mobile-menu-account">{accountAction}</div>
              ) : null}
            </>
          ) : (
            <>
              {navigationItems.map((item) => (
                <button
                  className="mobile-menu-row"
                  key={item.path}
                  type="button"
                  onClick={() => go(item.path)}
                >
                  <item.icon />
                  {item.label}
                </button>
              ))}
              <button
                className="mobile-menu-row"
                type="button"
                onClick={() => setView("settings")}
              >
                <GearIcon /> Settings
              </button>
            </>
          )}
        </div>
        <div className="mobile-menu-bar">
          {navigationItems.slice(0, 3).map((item) => (
            <button
              key={item.path}
              type="button"
              aria-current={section === item.path ? "page" : undefined}
              onClick={() => go(item.path)}
            >
              <item.icon />
              <span>{item.label}</span>
            </button>
          ))}
          <button
            type="button"
            onClick={() => {
              setView("closed");
              command();
            }}
          >
            <MagnifyingGlassIcon />
            <span>Command</span>
          </button>
          <button
            type="button"
            aria-expanded={view !== "closed"}
            aria-controls="mobile-menu-panel"
            onClick={() => setView(view === "closed" ? "main" : "closed")}
          >
            <GearIcon />
            <span>More</span>
          </button>
        </div>
      </div>
    </nav>
  );
}

function WorkspaceSettings({
  actions,
  accountAction,
}: {
  actions: SettingsAction[];
  accountAction?: ReactElement;
}) {
  const { isMobile, setOpenMobile } = useSidebar();
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  useInertBackground(menu);
  const select = (action: SettingsAction) => {
    if (isMobile) setOpenMobile(false);
    action.select();
  };
  return (
    <DropdownMenu>
      <DropdownMenu.Trigger
        render={
          <Sidebar.MenuButton
            icon={GearIcon}
            tooltip="Settings"
            aria-label="Settings"
          >
            Settings
          </Sidebar.MenuButton>
        }
      />
      <DropdownMenu.Content side="top" align="start" className="settings-menu">
        <DropdownMenu.Group ref={setMenu}>
          {actions.map((action) => (
            <Fragment key={action.label}>
              {action.separator ? <DropdownMenu.Separator /> : null}
              <DropdownMenu.Item
                icon={action.icon}
                onClick={() => select(action)}
              >
                <span>
                  {action.label}
                  {action.detail ? (
                    <small className="settings-key-status">
                      {action.detail}
                    </small>
                  ) : null}
                </span>
              </DropdownMenu.Item>
            </Fragment>
          ))}
          {accountAction ? (
            <>
              <DropdownMenu.Separator />
              <DropdownMenu.Item render={accountAction} />
            </>
          ) : null}
        </DropdownMenu.Group>
      </DropdownMenu.Content>
    </DropdownMenu>
  );
}

function WorkspaceView(props: {
  route: Route;
  returnFindingId?: string;
  returnDisclosures?: Record<string, boolean>;
  state: State;
  initialFeed?: BugFeedResult;
  detail?: Detail;
  queueFinding?: FindingQueueDetail;
  search: string;
  projectFilter: string;
  setProjectFilter: (value: string) => void;
  runPage: number;
  setRunPage: (page: number) => void;
  runTab: string;
  setRunTab: (tab: string) => void;
  request: RequestFn;
  act: (action: () => Promise<void>) => Promise<void>;
  refresh: (forceQueueFinding?: boolean) => Promise<void>;
  openEditor: (editor: EditorState) => void;
  start: (id: string) => void;
  startProgress?: RunStartProgress;
  notify: (message: string) => void;
  confirmChoice: (
    title: string,
    description: string,
    action?: string,
    destructive?: boolean,
  ) => Promise<boolean>;
  openDeploymentConnection: (agentId: string) => void;
  resumeLinearFindingId?: string;
  clearResumeLinearFinding: () => void;
}) {
  if (props.route.name === "reviews")
    return <Reviews request={props.request} location={props.route} />;
  if (props.route.name === "feed")
    return (
      <BugFeed
        key={`${props.search}:${props.projectFilter}`}
        request={props.request}
        search={props.search}
        projectId={props.projectFilter}
        revision={props.state.revision}
        runs={props.state.runs}
        initialFeed={props.initialFeed}
        empty={<BugFeedEmpty {...props} />}
      />
    );
  if (props.route.name === "run")
    return props.detail ? (
      <RunView key={props.detail.run.id} {...props} detail={props.detail} />
    ) : (
      <SkeletonView />
    );
  if (props.route.name === "agent")
    return <AgentView {...props} id={props.route.id} />;
  if (props.route.name === "finding")
    return props.queueFinding ? (
      <FindingView
        {...props}
        queueFinding={props.queueFinding}
        id={props.route.id}
      />
    ) : (
      <SkeletonView />
    );
  if (props.route.name === "findings") return <FindingsView {...props} />;
  if (props.route.name === "runs") return <RunsView {...props} />;
  return <AgentsView {...props} />;
}

function SkeletonView() {
  return (
    <LayerCard className="loading-card">
      <SkeletonLine />
      <SkeletonLine />
      <SkeletonLine />
    </LayerCard>
  );
}

function AgentsView({
  state,
  search,
  projectFilter,
  runPage,
  setRunPage,
  openEditor,
  start,
  startProgress,
  request,
}: Parameters<typeof WorkspaceView>[0]) {
  if (state.bounded)
    return (
      <PagedHistory<Agent & { latestRun?: RunSummary; projectName?: string }>
        kind="agent"
        revision={state.revision}
        request={request}
        query={{ search, projectId: projectFilter || undefined }}
        empty={<EmptyState title="No matching agents" />}
      >
        {(items) => (
          <LayerCard className="table-card">
            <Table>
              <Table.Header variant="compact">
                <Table.Row>
                  <Table.Head>Agent</Table.Head>
                  <Table.Head>Latest result</Table.Head>
                  <Table.Head>Controls</Table.Head>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {items.map((agent) => (
                  <AgentRow
                    key={agent.id}
                    agent={agent}
                    state={state}
                    openEditor={openEditor}
                    start={start}
                    startProgress={startProgress}
                    latestRun={agent.latestRun}
                    projectName={agent.projectName}
                  />
                ))}
              </Table.Body>
            </Table>
          </LayerCard>
        )}
      </PagedHistory>
    );
  const agents = state.agents.filter(
    (agent) =>
      (!projectFilter || agent.projectId === projectFilter) &&
      `${agent.name} ${agent.task}`
        .toLowerCase()
        .includes(search.toLowerCase()),
  );
  const pages = Math.max(1, Math.ceil(agents.length / 50));
  const current = Math.min(runPage, pages);
  if (!agents.length)
    return (
      <EmptyState
        title={state.agents.length ? "No matching agents" : "No agents"}
        action={
          <Button
            onClick={() =>
              openEditor({ type: state.projects.length ? "agent" : "setup" })
            }
          >
            Create agent
          </Button>
        }
      ></EmptyState>
    );
  return (
    <LayerCard className="table-card">
      <div className="list-heading">
        <span>
          {agents.length} {agents.length === 1 ? "agent" : "agents"}
        </span>
      </div>
      <Table>
        <Table.Header variant="compact">
          <Table.Row>
            <Table.Head>Agent</Table.Head>
            <Table.Head>Latest result</Table.Head>
            <Table.Head>Controls</Table.Head>
          </Table.Row>
        </Table.Header>
        <Table.Body>
          {agents.slice((current - 1) * 50, current * 50).map((agent) => (
            <AgentRow
              key={agent.id}
              agent={agent}
              state={state}
              openEditor={openEditor}
              start={start}
              startProgress={startProgress}
            />
          ))}
        </Table.Body>
      </Table>
      {pages > 1 ? (
        <Pagination
          page={current}
          perPage={50}
          totalCount={agents.length}
          setPage={setRunPage}
          controls="simple"
        />
      ) : null}
    </LayerCard>
  );
}

function AgentRow({
  projectName,
  latestRun,
  agent,
  state,
  openEditor,
  start,
  startProgress,
}: {
  projectName?: string;
  latestRun?: RunSummary;
  agent: Agent;
  state: State;
  openEditor: (editor: EditorState) => void;
  start: (id: string) => void;
  startProgress?: RunStartProgress;
}) {
  const run = latestRun || state.runs.find((item) => item.agentId === agent.id);
  const active = run && !terminalRun(run.state);
  const confirmed =
    run?.confirmedFindings ??
    state.findings.filter(
      (finding) => finding.runId === run?.id && finding.status === "confirmed",
    ).length;
  return (
    <Table.Row>
      <Table.Cell>
        <Link className="row-link" href={`#agent/${agent.id}`}>
          <span className="name">{agent.name}</span>
        </Link>
        <span className="sub">
          {projectName ||
            state.projects.find((project) => project.id === agent.projectId)
              ?.name}{" "}
          ·{" "}
          {agent.regression || agent.nativeRegression
            ? "Regression test"
            : agent.role}
        </span>
        {agent.scheduleDisabledReason ? (
          <span className="sub">
            Schedule disabled: {agent.scheduleDisabledReason}
          </span>
        ) : null}
        <span className="agent-task">{agent.task}</span>
      </Table.Cell>
      <Table.Cell>
        {run ? (
          <>
            <StatusBadge value={run.regressionResult || run.state} />
            <span className="sub">
              {confirmed
                ? `${confirmed} confirmed ${confirmed === 1 ? "finding" : "findings"}`
                : run.stopReason || <LocalDate value={run.createdAt} />}
            </span>
          </>
        ) : (
          <span className="muted">Not started</span>
        )}
      </Table.Cell>
      <Table.Cell>
        <div className="actions">
          {active ? (
            <ControlTooltip label="Open run">
              <Button
                variant="secondary"
                shape="square"
                icon={<ListChecksIcon />}
                aria-label="Open run"
                title="Open run"
                onClick={() => navigate(`run/${run.id}`)}
              />
            </ControlTooltip>
          ) : (
            <RunButton
              compact
              agentId={agent.id}
              progress={startProgress}
              onClick={() => start(agent.id)}
            />
          )}
          <ControlTooltip label={`Edit ${agent.name}`}>
            <Button
              variant="ghost"
              shape="square"
              icon={<EditIcon />}
              title={`Edit ${agent.name}`}
              aria-label={`Edit ${agent.name}`}
              onClick={() => openEditor({ type: "agent", id: agent.id })}
            />
          </ControlTooltip>
        </div>
      </Table.Cell>
    </Table.Row>
  );
}

function AgentView({
  id,
  state,
  openEditor,
  start,
  request,
  act,
  confirmChoice,
  startProgress,
  openDeploymentConnection,
}: Parameters<typeof WorkspaceView>[0] & { id: string }) {
  const [savingModel, setSavingModel] = useState(false);
  const agent = state.agents.find((item) => item.id === id);
  if (!agent) return <SkeletonView />;
  const runs = state.runs.filter((run) => run.agentId === id);
  const changeModel = async (model: ModelId) => {
    await changeExecutionSettings({ model });
  };
  const changeExecutionSettings = async (settings: {
    model?: ModelId;
    execution?: Execution;
  }) => {
    setSavingModel(true);
    try {
      await act(async () => {
        await request(`/api/agents/${id}`, "PUT", { ...agent, ...settings });
      });
    } finally {
      setSavingModel(false);
    }
  };
  const remove = async () => {
    if (
      !(await confirmChoice(
        "Delete agent?",
        `Delete ${agent.name}? Run history stays saved. Evidence follows your retention setting.`,
        "Delete agent",
        true,
      ))
    )
      return;
    await act(async () => {
      await request(`/api/agents/${id}`, "DELETE");
      navigate("agents");
    });
  };
  return (
    <>
      <div className="detail-head">
        <p>{agent.task}</p>
        <div className="actions">
          <Button
            variant="secondary"
            onClick={() => openEditor({ type: "agent", id })}
          >
            {agent.regression || agent.nativeRegression
              ? "Edit test settings"
              : "Edit assignment"}
          </Button>
          {!(agent.regression || agent.nativeRegression) ? (
            <Button
              variant="secondary"
              onClick={() => openEditor({ type: "agent", id, copy: true })}
            >
              Copy agent
            </Button>
          ) : null}
          {state.hosted ? (
            <Button
              variant="secondary"
              onClick={() => openDeploymentConnection(id)}
            >
              Run after deployment
            </Button>
          ) : null}
          <Button variant="secondary-destructive" onClick={() => void remove()}>
            Delete agent
          </Button>
          <RunButton
            agentId={id}
            disabled={savingModel}
            progress={startProgress}
            onClick={() => start(id)}
          />
        </div>
      </div>
      {agent.scheduleDisabledReason ? (
        <Banner
          variant="alert"
          title={`Schedule disabled: ${agent.scheduleDisabledReason}`}
        />
      ) : null}
      <DeferredContent>
        <Repairs projectId={agent.projectId} request={request} />
      </DeferredContent>
      <div className="detail-grid">
        <LayerCard className="panel">
          <h3>Runs</h3>
          {state.bounded ? (
            <PagedHistory<RunSummary>
              kind="run"
              request={request}
              query={{ agentId: id }}
              empty={<p>No runs yet.</p>}
            >
              {(items) => <RunList runs={items} state={state} />}
            </PagedHistory>
          ) : runs.length ? (
            <RunList runs={runs} state={state} />
          ) : (
            <p>No runs yet.</p>
          )}
        </LayerCard>
        <LayerCard className="panel">
          <h3>Assignment</h3>
          <Facts
            items={[
              ["Role", agent.role],
              [
                "Stop rule",
                agent.regression
                  ? "Saved assertion"
                  : agent.mode === "first"
                    ? "First issue report"
                    : agent.mode === "vanilla"
                      ? "Explore within limits"
                      : "Follow the saved scope",
              ],
              [
                "Limits",
                agent.mode === "vanilla"
                  ? `$${(agent.maxCostCents / 100).toFixed(2)} projected cost limit`
                  : `${agent.maxMinutes} minutes · ${agent.maxActions} actions`,
              ],
              ["Schedule", scheduleText(agent)],
            ]}
          />
          {!(agent.regression || agent.nativeRegression) ? (
            <>
              <label className="model-choice">
                Model
                <select
                  value={agent.model || DEFAULT_MODEL}
                  disabled={
                    savingModel ||
                    Boolean(startProgress) ||
                    runs.some((run) => !terminalRun(run.state))
                  }
                  onChange={(event) =>
                    void changeModel(event.target.value as ModelId)
                  }
                >
                  {MODEL_IDS.map((id) => (
                    <option key={id} value={id}>
                      {MODELS[id].name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="model-choice">
                Execution
                <select
                  value={agent.execution || "openai_hosted"}
                  disabled={
                    savingModel ||
                    Boolean(startProgress) ||
                    runs.some((run) => !terminalRun(run.state))
                  }
                  onChange={(event) =>
                    void changeExecutionSettings({
                      execution: event.target.value as Execution,
                    })
                  }
                >
                  {EXECUTION_IDS.map((execution) => (
                    <option key={execution} value={execution}>
                      {EXECUTIONS[execution]}
                    </option>
                  ))}
                </select>
              </label>
              {agent.execution === "local_worker" ? (
                <p className="hint">
                  Requires a local Lux instance with Podman. Model usage is
                  billed to your OpenAI key.
                </p>
              ) : null}
              <p className="hint">
                Standard model rates per million tokens: $
                {MODELS[agent.model || DEFAULT_MODEL].input / 1000000} input and
                ${MODELS[agent.model || DEFAULT_MODEL].output / 1000000} output.{" "}
                {agent.execution !== "local_worker"
                  ? "OpenAI bills model and sandbox usage to your key."
                  : null}
              </p>
            </>
          ) : (
            <p>The native agent checks the saved expectation.</p>
          )}
          {agent.mode !== "vanilla" ? <h3>Scope</h3> : null}
          {agent.mode !== "vanilla"
            ? agent.rules.map((rule, index) => (
                <p key={`${rule.path}-${index}`}>
                  <code className="scope">
                    {rule.methods.join(", ")} {rule.path}
                  </code>
                  <br />
                  {rule.purpose} · {rule.effect}
                </p>
              ))
            : null}
          {agent.nativeRegression ? (
            <>
              <h3>Saved expectation</h3>
              <p>{agent.nativeRegression.expected}</p>
              <p>{agent.nativeRegression.steps}</p>
              <Link href={`#finding/${agent.nativeRegression.findingId}`}>
                Original finding
              </Link>
            </>
          ) : null}
          {agent.regression ? (
            <>
              <h3>Saved assertion</h3>
              <pre>{JSON.stringify(agent.regression.assertion, null, 2)}</pre>
              <p>{agent.regression.steps.length} saved actions</p>
              <Link href={`#finding/${agent.regression.findingId}`}>
                Original finding
              </Link>
            </>
          ) : null}
          <ContractGoals expectations={agent.expectations} />
        </LayerCard>
      </div>
    </>
  );
}

function ContractGoals({
  expectations,
}: {
  expectations?: ContractExpectation[];
}) {
  if (!expectations?.length) return null;
  return (
    <>
      <h3>Contract goals</h3>
      {expectations.map((item, index) => (
        <div key={`${item.source.name}-${item.source.location}-${index}`}>
          <strong>
            {item.method} {item.path}: {item.goal}
          </strong>
          <br />
          {item.expected}
          <br />
          <small>
            Source: {item.source.name}, {item.source.location}
          </small>
          <details>
            <summary>View source text</summary>
            <span className="contract-source">{item.source.excerpt}</span>
          </details>
          {item.response?.content.some(
            (entry) => entry.schema !== undefined,
          ) ? (
            <details>
              <summary>View response schema</summary>
              <pre className="contract-schema">
                {JSON.stringify(item.response.content, null, 2)}
              </pre>
            </details>
          ) : null}
        </div>
      ))}
    </>
  );
}

function scheduleText(agent: Agent) {
  if (!agent.intervalMinutes && !agent.cronExpression)
    return agent.scheduleDisabledReason ?? "Manual";
  const frequency = agent.cronExpression
    ? `Cron: ${agent.cronExpression} (${agent.scheduleTimeZone})`
    : `At least ${agent.intervalMinutes} minutes apart · ${(agent.scheduleWindow?.days ?? [0, 1, 2, 3, 4, 5, 6]).map((day) => weekDays[day]).join(", ")} · ${agent.scheduleWindow?.start ?? "00:00"}–${agent.scheduleWindow?.end ?? "24:00"} UTC`;
  const total = scheduledRunLimit(agent);
  return `${frequency} · ${agent.scheduledRunsTotal ?? 0}${total ? ` of ${total}` : ""} scheduled runs · ${agent.scheduledRuns ?? 0} of ${agent.scheduleWindow.maxRunsPerMonth} this month · ${agent.skippedScheduledRuns ?? 0} skipped · Next ${agent.nextRunAt ? new Date(agent.nextRunAt).toLocaleString() : "none"}${agent.scheduleEndAt ? ` · Ends ${new Date(agent.scheduleEndAt).toLocaleString()}` : ""}${agent.maxScheduledMinutes ? ` · ${agent.scheduledReservedMinutes ?? 0} of ${agent.maxScheduledMinutes} reserved minutes` : ""}${agent.maxScheduledCostCents ? ` · $${((agent.scheduledCostCapacityCents ?? 0) / 100).toFixed(2)} of $${(agent.maxScheduledCostCents / 100).toFixed(2)} cost capacity` : ""}${agent.lastScheduleSkipReason ? ` · Last skip: ${agent.lastScheduleSkipReason}` : ""}`;
}

function RunsView(props: Parameters<typeof WorkspaceView>[0]) {
  if (props.state.bounded)
    return (
      <PagedHistory<RunSummary>
        kind="run"
        revision={props.state.revision}
        request={props.request}
        query={{
          search: props.search,
          projectId: props.projectFilter || undefined,
        }}
        empty={<EmptyState title="No matching runs" />}
      >
        {(runs) => (
          <LayerCard className="list-card">
            <RunList runs={runs} state={props.state} />
          </LayerCard>
        )}
      </PagedHistory>
    );
  const runs = props.state.runs.filter(
    (run) =>
      (!props.projectFilter || run.projectId === props.projectFilter) &&
      `${run.agentName} ${run.id} ${run.state} ${run.stopReason ?? ""}`
        .toLowerCase()
        .includes(props.search.toLowerCase()),
  );
  if (!runs.length)
    return (
      <EmptyState title="No matching runs">
        Start an agent to record its tests and results.
      </EmptyState>
    );
  return (
    <LayerCard className="list-card">
      <div className="list-heading">
        <span>
          {runs.length} {runs.length === 1 ? "run" : "runs"}
        </span>
      </div>
      <RunList
        runs={runs}
        state={props.state}
        page={props.runPage}
        setPage={props.setRunPage}
      />
    </LayerCard>
  );
}

function RunList({
  runs,
  state,
  page = 1,
  setPage,
}: {
  runs: RunSummary[];
  state: State;
  page?: number;
  setPage?: (page: number) => void;
}) {
  const counts = useMemo(
    () => confirmedFindingCounts(state.findings),
    [state.findings],
  );
  const current = Math.min(page, Math.max(1, Math.ceil(runs.length / 50)));
  return (
    <>
      <div className="run-list">
        {runs.slice((current - 1) * 50, current * 50).map((run) => (
          <Link className="run-row" href={`#run/${run.id}`} key={run.id}>
            <div>
              <span className="name">{run.agentName}</span>
              <span className="sub">
                {date(run.createdAt)} · {run.actions} actions · confirmed
                findings: {run.confirmedFindings ?? counts.get(run.id) ?? 0}
              </span>
              <span className="sub">{run.stopReason ?? ""}</span>
            </div>
            <StatusBadge value={run.regressionResult || run.state} />
          </Link>
        ))}
      </div>
      {setPage ? (
        <Pagination
          page={current}
          setPage={setPage}
          perPage={50}
          totalCount={runs.length}
          controls="simple"
        />
      ) : null}
    </>
  );
}

function FindingsView(props: Parameters<typeof WorkspaceView>[0]) {
  return <FindingQueueView {...props} />;
}

function FindingQueueView(props: Parameters<typeof WorkspaceView>[0]) {
  const [workspaces, setWorkspaces] = useState<FindingWorkspace[]>([]);
  const [workspaceOwner, setWorkspaceOwner] = useState("");
  const [queue, setQueue] = useState<FindingQueue>();
  const [members, setMembers] = useState<
    { userId: string; email: string; role: string }[]
  >([]);
  const [notifications, setNotifications] = useState<
    {
      id: string;
      workspaceOwner: string;
      findingId: string;
      kind: string;
      title: string;
      createdAt: string;
      readAt?: string;
    }[]
  >([]);
  const [showNotifications, setShowNotifications] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [priority, setPriority] = useState("");
  const [severity, setSeverity] = useState("");
  const [queueState, setQueueState] = useState("");
  const [assignee, setAssignee] = useState("");
  const [includeClosed, setIncludeClosed] = useState(false);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [unreadChanged, setUnreadChanged] = useState(0);
  const sequence = useRef(0);
  const loadWorkspaces = useCallback(async () => {
    const values = await props.request<FindingWorkspace[]>(
      "/api/findings/workspaces",
    );
    setWorkspaces(values);
    const saved = localStorage.getItem("lux-finding-workspace");
    const selected =
      values.find((item) => item.owner === saved) ||
      values.find((item) => item.current) ||
      values[0];
    if (selected) setWorkspaceOwner(selected.owner);
  }, [props.request]);
  useEffect(() => {
    void loadWorkspaces().catch((cause) =>
      setError(
        cause instanceof Error ? cause.message : "Cannot load finding queues.",
      ),
    );
    const update = () => void loadWorkspaces();
    window.addEventListener("lux:finding-workspace", update);
    return () => window.removeEventListener("lux:finding-workspace", update);
  }, [loadWorkspaces]);
  useEffect(() => {
    setPage(1);
  }, [props.search, props.projectFilter]);
  useEffect(() => {
    if (!workspaceOwner) return;
    localStorage.setItem("lux-finding-workspace", workspaceOwner);
    void props
      .request<{ members: { userId: string; email: string; role: string }[] }>(
        `/api/findings/team?workspaceOwner=${encodeURIComponent(workspaceOwner)}`,
      )
      .then((team) => setMembers(team.members))
      .catch(() => setMembers([]));
  }, [props.request, workspaceOwner]);
  useEffect(() => {
    if (!workspaceOwner) return;
    const requestNumber = ++sequence.current;
    const timer = window.setTimeout(() => {
      setLoading(true);
      void props
        .request<FindingQueue>("/api/findings/search", "POST", {
          search: props.search,
          projectId: props.projectFilter || undefined,
          state: queueState || undefined,
          priority: priority || undefined,
          severity: severity || undefined,
          assigneeId: assignee === "unassigned" ? "" : assignee || undefined,
          includeClosed,
          page,
          pageSize: 50,
          workspaceOwner,
        })
        .then((value) => {
          if (sequence.current === requestNumber) setQueue(value);
        })
        .catch((cause) => {
          if (sequence.current === requestNumber)
            setError(
              cause instanceof Error ? cause.message : "Cannot load findings.",
            );
        })
        .finally(() => {
          if (sequence.current === requestNumber) setLoading(false);
        });
    }, 120);
    return () => window.clearTimeout(timer);
  }, [
    props.request,
    props.search,
    props.projectFilter,
    queueState,
    priority,
    severity,
    assignee,
    includeClosed,
    page,
    workspaceOwner,
    revision,
  ]);
  const loadNotifications = useCallback(async () => {
    setNotifications(
      await props.request<typeof notifications>("/api/findings/notifications"),
    );
  }, [props.request]);
  useEffect(() => {
    void loadNotifications().catch(() => undefined);
  }, [loadNotifications, unreadChanged]);
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        setRevision((value) => value + 1);
        setUnreadChanged((value) => value + 1);
      }
    }, 30000);
    const visible = () => {
      if (document.visibilityState === "visible") {
        setRevision((value) => value + 1);
        setUnreadChanged((value) => value + 1);
      }
    };
    document.addEventListener("visibilitychange", visible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", visible);
    };
  }, []);
  const updateFinding = async (finding: Finding, body: unknown) => {
    setError("");
    try {
      await props.request(`/api/findings/${finding.id}/queue`, "PUT", body);
      setRevision((value) => value + 1);
      setUnreadChanged((value) => value + 1);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not update finding.",
      );
    }
  };
  const clearFilters = () => {
    props.setProjectFilter("");
    setQueueState("");
    setPriority("");
    setSeverity("");
    setAssignee("");
    setPage(1);
  };
  const openNotification = async (item: (typeof notifications)[number]) => {
    if (!item.readAt) {
      try {
        await props.request("/api/findings/notifications/read", "POST", {
          ids: [item.id],
          workspaceOwner: item.workspaceOwner,
        });
        setUnreadChanged((value) => value + 1);
      } catch (cause) {
        setError(
          cause instanceof Error
            ? cause.message
            : "Could not mark this notification as read.",
        );
      }
    }
    navigate(`finding/${item.findingId}`);
  };
  const unread = notifications.filter((item) => !item.readAt).length;
  const selectedWorkspace = workspaces.find(
    (item) => item.owner === workspaceOwner,
  );
  const assigneeOptions = Object.fromEntries(
    members.map((member) => [
      member.userId,
      member.role === "owner"
        ? "Workspace owner"
        : member.email || member.userId,
    ]),
  );
  const hasFilters = Boolean(
    props.search ||
    props.projectFilter ||
    queueState ||
    priority ||
    severity ||
    assignee ||
    includeClosed,
  );
  if (!queue && !error) return <SkeletonView />;
  const ownEmptyQueue =
    queue &&
    !queue.total &&
    !hasFilters &&
    selectedWorkspace?.current &&
    !props.state.findings.length;
  return (
    <div className="finding-queue-view">
      {ownEmptyQueue && !error ? <BugFeedEmpty {...props} /> : null}
      {!ownEmptyQueue || workspaces.length > 1 || error ? (
        <>
          <div className="finding-queue-toolbar">
            <Select
              aria-label="Finding queue"
              value={workspaceOwner || null}
              items={Object.fromEntries(
                workspaces.map((item) => [
                  item.owner,
                  item.current ? "My queue" : item.name,
                ]),
              )}
              onValueChange={(value) => {
                setWorkspaceOwner(String(value || ""));
                setPage(1);
                clearFilters();
              }}
              placeholder="Choose queue"
            />
            <Select
              aria-label="Filter by project"
              value={props.projectFilter || null}
              items={{
                "": "All projects",
                ...Object.fromEntries(
                  (queue?.projects || []).map((project) => [
                    project.id,
                    project.name,
                  ]),
                ),
              }}
              onValueChange={(value) => {
                props.setProjectFilter(String(value || ""));
                setPage(1);
              }}
              placeholder="All projects"
            />
            <Select
              aria-label="Filter by state"
              value={queueState || null}
              items={{
                "": "All states",
                ...Object.fromEntries(
                  (queue?.workflow || []).map((state) => [
                    state.key,
                    state.name,
                  ]),
                ),
              }}
              onValueChange={(value) => {
                setQueueState(String(value || ""));
                setPage(1);
              }}
              placeholder="All states"
            />
            <Select
              aria-label="Filter by priority"
              value={priority || null}
              items={{
                "": "All priorities",
                urgent: "Urgent",
                high: "High",
                normal: "Normal",
                low: "Low",
              }}
              onValueChange={(value) => {
                setPriority(String(value || ""));
                setPage(1);
              }}
              placeholder="All priorities"
            />
            <Select
              aria-label="Filter by severity"
              value={severity || null}
              items={{
                "": "All severities",
                critical: "Critical",
                high: "High",
                medium: "Medium",
                low: "Low",
              }}
              onValueChange={(value) => {
                setSeverity(String(value || ""));
                setPage(1);
              }}
              placeholder="All severities"
            />
            <Select
              aria-label="Filter by assignee"
              value={assignee || null}
              items={{
                "": "Anyone",
                unassigned: "Unassigned",
                ...assigneeOptions,
              }}
              onValueChange={(value) => {
                setAssignee(String(value || ""));
                setPage(1);
              }}
              placeholder="Anyone"
            />
            <Checkbox
              label="Include closed"
              checked={includeClosed}
              onCheckedChange={(value) => {
                setIncludeClosed(value);
                setPage(1);
              }}
            />
            <Button variant="secondary" onClick={() => setShowSettings(true)}>
              Queue settings
            </Button>
            <Button
              variant="secondary"
              onClick={() => setShowNotifications((value) => !value)}
            >
              Notifications{unread ? ` (${unread})` : ""}
            </Button>
          </div>
          {showNotifications ? (
            <LayerCard className="queue-notifications">
              <h3>Notifications</h3>
              {notifications.length ? (
                notifications.map((item) => (
                  <button
                    type="button"
                    className="queue-notification"
                    key={item.id}
                    onClick={() => void openNotification(item)}
                  >
                    {item.title}
                    <span className="sub">
                      {item.kind === "assigned"
                        ? "Assigned to you"
                        : "Finding updated"}{" "}
                      · {date(item.createdAt)}
                    </span>
                  </button>
                ))
              ) : (
                <p>No notifications yet.</p>
              )}
            </LayerCard>
          ) : null}
          {error ? (
            <p className="error-text" role="alert">
              {error}
            </p>
          ) : null}
          <LayerCard className="list-card">
            <div className="list-heading">
              <span>
                {loading
                  ? "Loading findings…"
                  : `${queue?.total ?? 0} findings`}
              </span>
              <Button variant="ghost" onClick={clearFilters}>
                Clear filters
              </Button>
            </div>
            {queue && !loading && !queue.items.length ? (
              <EmptyState title="No findings match these filters">
                Try a different state, project, priority, or search.
              </EmptyState>
            ) : null}
            <div className="finding-queue-list">
              {queue?.items.map((finding) => (
                <div className="finding-list-row queue-row" key={finding.id}>
                  <Link href={`#finding/${finding.id}`}>
                    <span className="name">{finding.title}</span>
                    <span className="sub">
                      {finding.projectName} · {finding.surface}
                    </span>
                    <span className="sub">
                      {finding.status} verification · {finding.severity}{" "}
                      severity · {date(finding.createdAt)}
                    </span>
                    {finding.observationCount &&
                    finding.observationCount > 1 ? (
                      <span className="sub">
                        {finding.observationCount} observations
                      </span>
                    ) : null}
                  </Link>
                  <div className="queue-row-controls">
                    <Select
                      aria-label={`Priority for ${finding.title}`}
                      value={finding.priority || "normal"}
                      items={{
                        urgent: "Urgent",
                        high: "High",
                        normal: "Normal",
                        low: "Low",
                      }}
                      onValueChange={(value) =>
                        void updateFinding(finding, { priority: String(value) })
                      }
                    />
                    <Select
                      aria-label={`State for ${finding.title}`}
                      value={finding.queueState || "triage"}
                      items={Object.fromEntries(
                        (queue?.workflow || []).map((item) => [
                          item.key,
                          item.name,
                        ]),
                      )}
                      onValueChange={(value) => {
                        const next = queue?.workflow.find(
                          (item) => item.key === value,
                        );
                        if (next?.category !== "open")
                          navigate(`finding/${finding.id}`);
                        else
                          void updateFinding(finding, { state: String(value) });
                      }}
                    />
                    <Select
                      aria-label={`Assignee for ${finding.title}`}
                      value={finding.assigneeId || ""}
                      items={{ "": "Unassigned", ...assigneeOptions }}
                      onValueChange={(value) =>
                        void updateFinding(finding, {
                          assigneeId: String(value || "") || null,
                        })
                      }
                    />
                  </div>
                </div>
              ))}
            </div>
            {queue && queue.total > queue.pageSize ? (
              <Pagination
                page={page}
                perPage={queue.pageSize}
                totalCount={queue.total}
                setPage={setPage}
                controls="simple"
              />
            ) : null}
          </LayerCard>
        </>
      ) : null}
      {showSettings && selectedWorkspace ? (
        <DeferredContent close={() => setShowSettings(false)}>
          <FindingQueueSettingsDialog
            workspace={selectedWorkspace}
            request={props.request}
            close={() => setShowSettings(false)}
            saved={() => {
              setRevision((value) => value + 1);
              void loadWorkspaces();
            }}
          />
        </DeferredContent>
      ) : null}
    </div>
  );
}

function BugFeedEmpty({
  state,
  openEditor,
  start,
  startProgress,
}: Parameters<typeof WorkspaceView>[0]) {
  const latest = state.runs[0];
  const active = state.runs.find((run) => !terminalRun(run.state));
  const agent =
    state.agents.find((item) => item.id === latest?.agentId) || state.agents[0];
  const project = state.projects.find((item) => item.id === active?.projectId);
  const failed = latest && ["failed", "blocked"].includes(latest.state);
  const activeTitles: Record<Run["state"], string> = {
    queued: `Waiting to test ${project?.name || active?.agentName}…`,
    running: `Testing ${project?.name || active?.agentName}…`,
    verifying: "Verifying a possible bug…",
    pausing: "Pausing the test…",
    paused: "Test paused.",
    stopping: "Stopping the test…",
    cleaning: "Cleaning up after the test…",
    blocked: "The test needs your attention.",
    completed: "No bugs found in the last run.",
    stopped: "No bugs found yet.",
    failed: "The last run could not finish.",
  };
  const title = active
    ? activeTitles[active.state]
    : !agent
      ? "Find your first bug."
      : !latest
        ? "Ready to test your app."
        : failed
          ? "The last run could not finish."
          : latest.state === "completed"
            ? "No bugs found in the last run."
            : "No bugs found yet.";
  return (
    <div data-bug-feed-empty>
      <EmptyState
        title={title}
        action={
          active || failed ? (
            <Button onClick={() => navigate(`run/${(active || latest)!.id}`)}>
              View run
            </Button>
          ) : agent ? (
            <RunButton
              agentId={agent.id}
              progress={startProgress}
              onClick={() => start(agent.id)}
            >
              {latest ? "Run again" : `Run ${agent.name}`}
            </RunButton>
          ) : (
            <Button
              id="start-testing"
              className="primary-action"
              onClick={() =>
                openEditor({ type: state.projects.length ? "agent" : "setup" })
              }
            >
              Start testing
            </Button>
          )
        }
      />
    </div>
  );
}

function FindingView({
  id,
  queueFinding,
  state,
  act,
  request,
  refresh,
  notify,
  resumeLinearFindingId,
  clearResumeLinearFinding,
}: Parameters<typeof WorkspaceView>[0] & {
  id: string;
  queueFinding: FindingQueueDetail;
}) {
  const { finding, activity, workflow, workspaceOwner, canVerify } =
    queueFinding;
  useEffect(() => {
    void request(`/api/findings/${id}/read`, "PUT", {}).catch((cause) =>
      notify(
        cause instanceof Error ? cause.message : "Could not save read status.",
      ),
    );
  }, [id, request, notify]);
  const [members, setMembers] = useState<
    { userId: string; email: string; role: string }[]
  >([]);
  // Open -> canceled and closed -> open require a reason. Other transitions
  // use the same queue API directly; it remains the authority for legal moves.
  // Editing -> saving -> closed on success, or editing on failure. Cancel
  // discards the draft; repeated submission is disabled while saving.
  const [transition, setTransition] = useState<{
    state: string;
    reason: string;
    phase: "editing" | "saving";
  }>();
  const [error, setError] = useState("");
  const [evidenceAttempt, setEvidenceAttempt] = useState(0);
  const [evidenceState, setEvidenceState] = useState<
    | { state: "loading" }
    | { state: "ready"; detail: Detail }
    | { state: "failed"; message: string }
  >({ state: "loading" });
  const runDetail =
    evidenceState.state === "ready" ? evidenceState.detail : undefined;
  const [linearOpen, setLinearOpen] = useState(false);
  const [actionsOpen, setActionsOpen] = useState(false);
  const actionsTrigger = useRef<HTMLButtonElement>(null);
  const closeActions = () => {
    setActionsOpen(false);
    actionsTrigger.current?.focus();
  };
  useEffect(() => {
    if (resumeLinearFindingId === id) setLinearOpen(true);
  }, [resumeLinearFindingId, id]);
  useEffect(() => {
    let current = true;
    setEvidenceState({ state: "loading" });
    void request<Detail>(`/api/runs/${finding.runId}`)
      .then((detail) => {
        if (current) setEvidenceState({ state: "ready", detail });
      })
      .catch((cause) => {
        if (current)
          setEvidenceState({
            state: "failed",
            message:
              cause instanceof Error
                ? cause.message
                : "Evidence could not be loaded.",
          });
      });
    return () => {
      current = false;
    };
  }, [finding.runId, request, evidenceAttempt]);
  useEffect(() => {
    void request<{
      members: { userId: string; email: string; role: string }[];
    }>(
      `/api/findings/team?workspaceOwner=${encodeURIComponent(workspaceOwner)}`,
    )
      .then((team) => setMembers(team.members))
      .catch(() => setMembers([]));
  }, [request, workspaceOwner]);
  const update = async (body: unknown) => {
    setError("");
    try {
      await request(`/api/findings/${id}/queue`, "PUT", body);
      await refresh(true);
      return true;
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Could not update the finding.",
      );
      return false;
    }
  };
  const memberItems = Object.fromEntries(
    members.map((member) => [
      member.userId,
      member.role === "owner"
        ? "Workspace owner"
        : member.email || member.userId,
    ]),
  );
  return (
    <div className="finding-queue-detail">
      <LayerCard className="queue-detail-card">
        <header className="queue-detail-heading">
          <div>
            <p className="sub">
              {finding.projectName} · {finding.surface}
            </p>
          </div>
          <Collapsible.Root
            className="finding-action-menu"
            open={actionsOpen}
            onOpenChange={setActionsOpen}
            onKeyDown={(event) => {
              if (event.key === "Escape" && actionsOpen) {
                event.preventDefault();
                closeActions();
              }
            }}
          >
            <Collapsible.Trigger
              render={<Button variant="secondary" ref={actionsTrigger} />}
            >
              Actions
            </Collapsible.Trigger>
            <Collapsible.Panel
              className="finding-action-list"
              role="group"
              aria-label="Finding actions"
            >
              <Button
                variant="ghost"
                icon={<ClipboardTextIcon />}
                onClick={() => {
                  closeActions();
                  void copyFindingReport(finding, notify);
                }}
              >
                Copy bug report
              </Button>
              <Link
                href={`/api/findings/${finding.id}/report`}
                onClick={closeActions}
              >
                Download report
              </Link>
              {finding.status === "confirmed" ? (
                <Button
                  variant="ghost"
                  onClick={() => {
                    closeActions();
                    setLinearOpen(true);
                  }}
                >
                  Linear issue
                </Button>
              ) : null}
              {canVerify && finding.status === "confirmed" ? (
                <FindingResolution
                  finding={finding}
                  state={state}
                  request={request}
                  act={act}
                  closeActions={closeActions}
                />
              ) : null}
            </Collapsible.Panel>
          </Collapsible.Root>
        </header>
        <FindingContent
          finding={finding}
          evidence={runDetail?.evidence}
          evidenceExpired={runDetail?.evidenceExpired}
        >
          {evidenceState.state === "failed" ? (
            <div role="alert">
              <p>{evidenceState.message}</p>
              <Button
                variant="secondary"
                onClick={() => setEvidenceAttempt((value) => value + 1)}
              >
                Retry evidence
              </Button>
            </div>
          ) : (
            <p role="status">Loading evidence…</p>
          )}
        </FindingContent>
        {runDetail &&
        !runDetail.evidenceExpired &&
        runDetail.evidence.some((item) =>
          finding.evidenceIds.includes(item.id),
        ) ? (
          <Collapsible.Root className="finding-linked-evidence">
            <Collapsible.DefaultTrigger>
              All linked evidence
            </Collapsible.DefaultTrigger>
            <Collapsible.DefaultPanel>
              <EvidenceList
                evidence={runDetail.evidence.filter((item) =>
                  finding.evidenceIds.includes(item.id),
                )}
                request={request}
                defaultOpen
              />
            </Collapsible.DefaultPanel>
          </Collapsible.Root>
        ) : null}
        {runDetail ? (
          <FindingAttachments
            finding={finding}
            evidence={runDetail.evidence}
            request={request}
            refresh={() => refresh(true)}
          />
        ) : null}
        {linearOpen && finding.status === "confirmed" ? (
          <DeferredContent
            close={() => {
              setLinearOpen(false);
              clearResumeLinearFinding();
            }}
          >
            <LinearFindingDialog
              finding={finding}
              request={request}
              close={() => {
                setLinearOpen(false);
                clearResumeLinearFinding();
              }}
            />
          </DeferredContent>
        ) : null}
        {canVerify && ["confirmed", "suspected"].includes(finding.status) ? (
          <DeferredContent>
            <Repairs
              key={finding.id}
              projectId={finding.projectId}
              findingId={finding.id}
              request={request}
              onChange={() => void refresh(true)}
            />
          </DeferredContent>
        ) : null}

        <Collapsible.Root>
          <Collapsible.DefaultTrigger>Manage bug</Collapsible.DefaultTrigger>
          <Collapsible.DefaultPanel className="options-panel" keepMounted>
            <div className="queue-controls">
              <Select
                aria-label="Finding priority"
                value={finding.priority || "normal"}
                items={{
                  urgent: "Urgent",
                  high: "High",
                  normal: "Normal",
                  low: "Low",
                }}
                onValueChange={(value) =>
                  void update({ priority: String(value) })
                }
              />
              <Select
                aria-label="Finding state"
                value={finding.queueState || "triage"}
                items={Object.fromEntries(
                  workflow.map((item) => [item.key, item.name]),
                )}
                onValueChange={(value) => {
                  const next = workflow.find((item) => item.key === value);
                  const current = workflow.find(
                    (item) => item.key === (finding.queueState || "triage"),
                  );
                  if (!next || next.key === (finding.queueState || "triage"))
                    return;
                  if (
                    next.category === "canceled" ||
                    (current?.category !== "open" && next.category === "open")
                  ) {
                    setError("");
                    setTransition({
                      state: next.key,
                      reason: "",
                      phase: "editing",
                    });
                  } else void update({ state: next.key });
                }}
              />
              <Select
                aria-label="Finding assignee"
                value={finding.assigneeId || ""}
                items={{ "": "Unassigned", ...memberItems }}
                onValueChange={(value) =>
                  void update({ assigneeId: String(value || "") || null })
                }
              />
            </div>
            {error ? (
              <p className="error-text" role="alert">
                {error}
              </p>
            ) : null}
            {finding.closeReason ? (
              <p className="queue-close-reason">{finding.closeReason}</p>
            ) : null}
            <section>
              <h3>Queue activity</h3>
              {activity.length ? (
                activity.map((event) => (
                  <div className="queue-activity-row" key={event.id}>
                    <span>
                      {event.kind.replaceAll("_", " ")}:{" "}
                      {String(event.toValue ?? "cleared")}
                    </span>
                    <span className="sub">
                      {event.reason || event.actor || event.actorUserId} ·{" "}
                      {date(event.createdAt)}
                    </span>
                  </div>
                ))
              ) : (
                <p className="sub">No queue changes yet.</p>
              )}
            </section>
          </Collapsible.DefaultPanel>
        </Collapsible.Root>
        <FindingHistoryPanel
          key={`${finding.id}:${finding.duplicateOf || ""}`}
          finding={finding}
          state={{ ...state, findings: queueFinding.groupingFindings }}
          request={request}
          act={act}
          refresh={() => refresh(true)}
          queueMode
          workspaceOwner={queueFinding.workspaceOwner}
        />
      </LayerCard>
      {transition ? (
        <Dialog.Root
          open
          disablePointerDismissal={transition.phase === "saving"}
          onOpenChange={(open) => {
            if (!open && transition.phase === "editing")
              setTransition(undefined);
          }}
        >
          <DialogFrame
            id="finding-transition"
            title={`Move to ${workflow.find((item) => item.key === transition.state)?.name || transition.state}`}
            onClose={() => {
              if (transition.phase === "editing") setTransition(undefined);
            }}
            footer={
              <>
                <Button
                  variant="secondary"
                  disabled={transition.phase === "saving"}
                  onClick={() => setTransition(undefined)}
                >
                  Cancel
                </Button>
                <Button
                  className="primary-action"
                  type="submit"
                  form="finding-transition-form"
                  disabled={
                    transition.phase === "saving" || !transition.reason.trim()
                  }
                >
                  {transition.phase === "saving" ? "Saving…" : "Move bug"}
                </Button>
              </>
            }
          >
            <form
              id="finding-transition-form"
              onSubmit={async (event) => {
                event.preventDefault();
                if (transition.phase !== "editing" || !transition.reason.trim())
                  return;
                setTransition({ ...transition, phase: "saving" });
                if (
                  await update({
                    state: transition.state,
                    reason: transition.reason.trim(),
                  })
                )
                  setTransition(undefined);
                else setTransition({ ...transition, phase: "editing" });
              }}
            >
              <Input
                label="Reason"
                required
                autoFocus
                maxLength={2000}
                value={transition.reason}
                disabled={transition.phase === "saving"}
                onValueChange={(reason) =>
                  setTransition({ ...transition, reason })
                }
              />
              {error ? (
                <p role="alert" className="error-text">
                  {error}
                </p>
              ) : null}
            </form>
          </DialogFrame>
        </Dialog.Root>
      ) : null}
    </div>
  );
}

function FindingHistoryPanel({
  finding,
  state,
  request,
  act,
  refresh,
  queueMode = false,
  workspaceOwner,
}: {
  workspaceOwner?: string;
  finding: Finding;
  state: { findings: (Finding | FindingQueueHistoryItem)[]; bounded?: boolean };
  request: RequestFn;
  act: (action: () => Promise<void>) => Promise<void>;
  refresh: (forceQueueFinding?: boolean) => Promise<void>;
  queueMode?: boolean;
}) {
  const [target, setTarget] = useState("");
  const [reason, setReason] = useState("");
  const rootId = finding.duplicateOf || finding.id;
  const observations = state.findings
    .filter((f) => f.id === rootId || f.duplicateOf === rootId)
    .sort((a, b) =>
      (b.observedAt || b.createdAt).localeCompare(a.observedAt || a.createdAt),
    );
  const choices = state.findings.filter(
    (f) =>
      f.projectId === finding.projectId &&
      f.status === "confirmed" &&
      f.id !== finding.id &&
      f.id !== finding.duplicateOf,
  );
  if (!["confirmed", "duplicate"].includes(finding.status)) return null;
  return (
    <Collapsible.Root className="run-disclosure">
      <Collapsible.DefaultTrigger>
        Bug history and grouping
      </Collapsible.DefaultTrigger>
      <Collapsible.DefaultPanel className="options-panel">
        {finding.duplicateOf ? (
          <p>
            This observation belongs to{" "}
            <Link href={`#finding/${finding.duplicateOf}`}>
              the original bug
            </Link>
            . {finding.duplicateReason}
          </p>
        ) : null}
        {finding.regressionOf ? (
          <p>Bug returned after a verified fix.</p>
        ) : null}
        {state.bounded ? (
          <PagedHistory<FindingQueueHistoryItem>
            kind="finding"
            request={request}
            query={{ rootId, workspaceOwner }}
            empty={<p>No saved observations.</p>}
          >
            {(items) => (
              <ul>
                {items.map((item) => (
                  <li key={item.id}>
                    <Link href={`#finding/${item.id}`}>{item.title}</Link>
                    {" · "}
                    {date(item.observedAt || item.createdAt)}
                  </li>
                ))}
              </ul>
            )}
          </PagedHistory>
        ) : (
          <ul>
            {observations.map((item) => (
              <li key={item.id}>
                <Link href={`#finding/${item.id}`}>{item.title}</Link>
                {" · "}
                {date(item.observedAt || item.createdAt)}
                {!queueMode && "runId" in item ? (
                  <>
                    {" · "}
                    <Link href={`#run/${item.runId}`}>Open run</Link>
                  </>
                ) : null}
                {item.regressionOf ? " · Bug returned" : ""}
              </li>
            ))}
          </ul>
        )}
        {state.bounded || choices.length || finding.duplicateOf ? (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void act(async () => {
                await request(`/api/findings/${finding.id}/group`, "PUT", {
                  duplicateOf: target === "separate" ? null : target,
                  reason,
                });
                setTarget("");
                setReason("");
                await refresh();
              });
            }}
            className="options-panel"
          >
            <p>
              Correct a grouping decision. Each observation keeps its evidence.
              The reason is saved in run activity.
            </p>
            {state.bounded ? (
              <HistorySelect
                kind="finding"
                request={request}
                query={{
                  projectId: finding.projectId,
                  status: "confirmed",
                  rootsOnly: true,
                  workspaceOwner,
                }}
                label="Original bug"
                value={target}
                onChange={setTarget}
                initialItems={{
                  ...(finding.duplicateOf
                    ? { separate: "Keep as a separate bug" }
                    : {}),
                  ...Object.fromEntries(choices.map((f) => [f.id, f.title])),
                }}
              />
            ) : (
              <Select
                aria-label="Original bug"
                value={target || null}
                onValueChange={(value) => setTarget(String(value || ""))}
                placeholder="Select a bug"
                items={{
                  ...(finding.duplicateOf
                    ? { separate: "Keep as a separate bug" }
                    : {}),
                  ...Object.fromEntries(
                    choices.map((f) => [f.id, `${f.title} · ${f.surface}`]),
                  ),
                }}
              />
            )}
            <Input
              aria-label="Grouping reason"
              placeholder="Reason for this change"
              required
              maxLength={2000}
              value={reason}
              onValueChange={setReason}
            />
            <Button type="submit" disabled={!target || !reason.trim()}>
              Save grouping
            </Button>
          </form>
        ) : null}
      </Collapsible.DefaultPanel>
    </Collapsible.Root>
  );
}

function FindingResolution({
  finding,
  state,
  request,
  act,
  closeActions,
}: {
  finding: Finding;
  state: State;
  request: RequestFn;
  act: (action: () => Promise<void>) => Promise<void>;
  closeActions: () => void;
}) {
  if (!["confirmed", "suspected"].includes(finding.status)) return null;
  const regression = state.agents.find(
    (agent) =>
      (agent.nativeRegression || agent.regression)?.findingId === finding.id,
  );
  const latest = state.runs.find((run) => run.id === finding.fixRunId);
  const active = latest && !terminalRun(latest.state);
  return (
    <>
      <Button
        variant="ghost"
        icon={<WrenchIcon />}
        disabled={Boolean(active)}
        onClick={() => {
          closeActions();
          void act(async () => {
            const run = await request<Run>(
              `/api/findings/${finding.id}/verify-fix`,
              "POST",
              {},
            );
            navigate(`run/${run.id}`);
          });
        }}
      >
        Verify fix
      </Button>
      {regression ? (
        <Link href={`#agent/${regression.id}`} onClick={closeActions}>
          Open regression test
        </Link>
      ) : (
        <Button
          variant="ghost"
          disabled={Boolean(active)}
          onClick={() => {
            closeActions();
            void act(async () => {
              const agent = await request<Agent>(
                `/api/findings/${finding.id}/regression`,
                "POST",
                {},
              );
              navigate(`agent/${agent.id}`);
            });
          }}
        >
          Save as regression test
        </Button>
      )}
      {finding.fixRunId ? (
        <Link href={`#run/${finding.fixRunId}`} onClick={closeActions}>
          Latest fix check
        </Link>
      ) : null}
    </>
  );
}

function RunView(
  props: Parameters<typeof WorkspaceView>[0] & { detail: Detail },
) {
  const {
    detail,
    state,
    runTab,
    setRunTab,
    request,
    act,
    notify,
    refresh,
    openEditor,
    start,
    confirmChoice,
    startProgress,
  } = props;
  const { run } = detail;
  const [showContinue, setShowContinue] = useState(false);
  const [selectedFindingId, setSelectedFindingId] = useState(
    props.returnFindingId || "",
  );
  const [disclosures, setDisclosures] = useState<Record<string, boolean>>(
    props.returnDisclosures || {},
  );
  const setDisclosure = (name: string, open: boolean) =>
    setDisclosures((current) => ({ ...current, [name]: open }));
  const terminal = runFinished(run);
  const confirmedCount = detail.findings.filter(
    (finding) => finding.status === "confirmed",
  ).length;
  const outcome =
    run.fixCheck || run.nativeCheck
      ? run.snapshot.agent.regression
        ? `Regression ${regressionOutcome(run)}`
        : run.fixResult?.status === "fixed"
          ? "Fix verified"
          : run.fixResult?.status === "still_failing"
            ? "Bug still reproduces"
            : run.state === "failed"
              ? "Fix check failed"
              : run.state === "blocked"
                ? "Fix check blocked"
                : run.state === "paused"
                  ? "Fix check paused"
                  : terminalRun(run.state)
                    ? "Fix check completed"
                    : "Checking the fix"
      : confirmedCount
        ? `${confirmedCount} confirmed ${confirmedCount === 1 ? "bug" : "bugs"}`
        : run.state === "completed"
          ? "No confirmed bugs found"
          : run.state === "failed"
            ? "Testing failed"
            : run.state === "blocked"
              ? "Testing blocked"
              : run.state === "stopped"
                ? "Testing stopped"
                : run.state === "queued"
                  ? "Waiting to start"
                  : run.state === "paused"
                    ? "Testing paused"
                    : "Testing in progress";
  const canPause = ["queued", "running", "verifying"].includes(run.state);
  const canResume =
    !terminal &&
    ["paused", "blocked"].includes(run.state) &&
    (!detail.worker || detail.worker.state === "active");
  const resumeBlocker = run.sessionCreating
    ? "Session creation needs reconciliation. Stop this run before starting another."
    : run.uncertainWrite
      ? "An external write has an unknown result. Review the activity before stopping this run."
      : detail.resources.some((resource) => resource.state === "failed")
        ? "Cleanup is unfinished. Review the remaining resources before retrying Stop."
        : detail.worker && detail.worker.state !== "active"
          ? "The worker is unavailable. Review cleanup before starting another run."
          : "";
  const control = async (command: string) => {
    if (
      command === "stop" &&
      !(await confirmChoice(
        "Stop this run?",
        run.snapshot.agent.mode === "vanilla"
          ? "Stop the agent and remove its hosted sandbox. This run cannot resume after it stops."
          : "Stop testing and clean up registered test resources. This run cannot resume after it stops.",
        "Stop and clean up",
        true,
      ))
    )
      return;
    if (
      command === "close" &&
      !(await confirmChoice(
        "Close this run?",
        "Close this run after manual review? This does not delete resources or certify cleanup.",
        "Close run",
      ))
    )
      return;
    await act(async () => {
      await request(`/api/runs/${run.id}/control`, "POST", { command });
    });
  };
  return (
    <>
      <div className="detail-head">
        <div>
          <div className="run-outcome-heading">
            <h2>{outcome}</h2>
            <StatusBadge value={run.state} />
          </div>
          <p className="run-target">{run.snapshot.project.origin}</p>
          {run.snapshot.agent.mode === "vanilla" && !detail.cost ? (
            <p>
              ${(run.snapshot.agent.maxCostCents / 100).toFixed(2)} projected
              cost limit
            </p>
          ) : null}
        </div>
        <div className="actions">
          <Button
            variant="secondary"
            aria-pressed={runTab === "details"}
            onClick={() =>
              setRunTab(runTab === "details" ? "overview" : "details")
            }
          >
            Run details
          </Button>
          {(run.state === "completed" ||
            (run.state === "blocked" && terminal)) &&
          !run.fixCheck &&
          !run.nativeCheck &&
          state.agents.some((agent) => agent.id === run.agentId) ? (
            <>
              <RunButton
                agentId={run.agentId}
                progress={startProgress}
                onClick={() => start(run.agentId)}
              >
                Run again
              </RunButton>
            </>
          ) : null}
          {["stopped", "blocked"].includes(run.state) &&
          !run.fixCheck &&
          !run.nativeCheck &&
          !hasFixedRunBudget(run) &&
          detail.worker &&
          !detail.evidenceExpired ? (
            <Button
              variant="secondary"
              disabled={
                detail.worker.state !== "retired" ||
                !hasCompleteRunCost(detail.cost) ||
                run.uncertainWrite ||
                run.sessionCreating ||
                detail.resources.some(
                  (resource) => resource.state !== "complete",
                )
              }
              onClick={() => setShowContinue(true)}
            >
              Continue with more allowance
            </Button>
          ) : null}
          {["stopped", "blocked"].includes(run.state) &&
          detail.evidenceExpired ? (
            <p className="hint">Evidence expired. Start a new run.</p>
          ) : null}
          {canPause ? (
            <Button variant="secondary" onClick={() => void control("pause")}>
              Pause
            </Button>
          ) : null}
          {canResume ? (
            <Button
              variant="secondary"
              disabled={Boolean(resumeBlocker)}
              onClick={() => void control("resume")}
            >
              Resume
            </Button>
          ) : null}
          {!terminal && !["stopping", "cleaning"].includes(run.state) ? (
            <Button
              variant="secondary"
              icon={<StopIcon />}
              onClick={() => void control("stop")}
            >
              Stop and clean up
            </Button>
          ) : null}
          <DropdownMenu>
            <DropdownMenu.Trigger
              render={<Button variant="secondary">More</Button>}
            />
            <DropdownMenu.Content align="end">
              {run.state === "completed" &&
              !run.fixCheck &&
              !run.nativeCheck &&
              state.agents.some((agent) => agent.id === run.agentId) ? (
                <DropdownMenu.Item
                  icon={<EditIcon />}
                  onClick={() =>
                    openEditor({
                      type: "agent",
                      id: run.agentId,
                      rerun: run.snapshot.agent,
                    })
                  }
                >
                  Edit and rerun
                </DropdownMenu.Item>
              ) : null}
              <DropdownMenu.Item href={`/api/runs/${run.id}/export`}>
                Export
              </DropdownMenu.Item>

              {detail.worker?.state === "retired" && run.state === "blocked" ? (
                <DropdownMenu.Item onClick={() => void control("close")}>
                  Close after manual review
                </DropdownMenu.Item>
              ) : null}
            </DropdownMenu.Content>
          </DropdownMenu>
        </div>
      </div>
      {showContinue ? (
        <DeferredContent close={() => setShowContinue(false)}>
          <ContinueRunDialog
            key={run.id}
            run={run}
            cost={detail.cost}
            remainingMinutes={state.usage?.remainingMinutes}
            request={request}
            close={() => setShowContinue(false)}
            done={refresh}
          />
        </DeferredContent>
      ) : null}
      {run.error ||
      run.state === "blocked" ||
      (run.state === "paused" && resumeBlocker) ? (
        <section
          className="run-recovery"
          aria-label="Run recovery"
          role="alert"
        >
          <p>
            {run.error ||
              run.stopReason ||
              "Testing needs attention before it can continue."}
          </p>
          {resumeBlocker && resumeBlocker !== run.error ? (
            <p>{resumeBlocker}</p>
          ) : null}
          <div className="actions">
            <Button variant="secondary" onClick={() => setRunTab("activity")}>
              Review activity
            </Button>
            {state.agents.some((agent) => agent.id === run.agentId) ? (
              <Button
                variant="secondary"
                onClick={() => openEditor({ type: "agent", id: run.agentId })}
              >
                Review agent settings
              </Button>
            ) : null}
          </div>
        </section>
      ) : null}
      {detail.resources.length ||
      detail.worker ||
      ["stopping", "cleaning"].includes(run.state) ? (
        <RunCleanup
          detail={detail}
          open={disclosures.cleanup}
          onOpenChange={(open) => setDisclosure("cleanup", open)}
        />
      ) : null}
      {run.deployment ? (
        <p className="hint">
          Started after the {run.deployment.environment} deployment of{" "}
          <a
            href={run.deployment.url}
            target="_blank"
            rel="noopener noreferrer"
          >
            {run.deployment.repository}
          </a>
          .
        </p>
      ) : null}
      {detail.cost ? (
        <RunCostSummary
          cost={detail.cost}
          open={disclosures.cost || false}
          onOpenChange={(open) => setDisclosure("cost", open)}
        />
      ) : null}
      <div className="run-layout">
        <div>
          <Tabs
            variant="underline"
            tabs={[
              { value: "overview", label: "Findings" },
              { value: "activity", label: "Activity" },
            ]}
            value={
              runTab === "details"
                ? ""
                : runTab === "overview"
                  ? "overview"
                  : "activity"
            }
            onValueChange={setRunTab}
          />
          {["activity", "trace", "evidence"].includes(runTab) ? (
            <div className="run-activity-modes">
              <Tabs
                variant="segmented"
                tabs={[
                  { value: "activity", label: "Timeline" },
                  { value: "trace", label: "Trace" },
                  { value: "evidence", label: "Evidence" },
                ]}
                value={runTab}
                onValueChange={setRunTab}
              />
            </div>
          ) : null}
          <div className="tab-panel">
            {runTab === "trace" ? (
              <DeferredContent>
                <TraceView detail={detail} request={request} />
              </DeferredContent>
            ) : null}
            {runTab === "overview" ? (
              <RunOverview
                detail={detail}
                request={request}
                selectedFindingId={selectedFindingId}
                selectFinding={setSelectedFindingId}
                disclosures={disclosures}
                setDisclosure={setDisclosure}
              />
            ) : null}
            {runTab === "activity" ? (
              <ActivityView detail={detail} request={request} />
            ) : null}
            {runTab === "evidence" ? (
              <RunEvidenceView detail={detail} request={request} />
            ) : null}
            {runTab === "details" ? <RunDetails detail={detail} /> : null}
          </div>
          {!run.fixCheck &&
          !run.nativeCheck &&
          ["running", "verifying"].includes(run.state) ? (
            <MessageForm
              run={run}
              request={request}
              act={act}
              notify={notify}
            />
          ) : null}
        </div>
      </div>
    </>
  );
}

function RunCostSummary({
  cost,
  open,
  onOpenChange,
}: {
  cost: CostReport;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const settled = Boolean(cost.prepaid?.settledAt);
  const unknown =
    !settled && (cost.meteringUnknown || cost.status === "incomplete");
  const amount = settled
    ? dollars(cost.prepaid!.chargedMicros || 0)
    : dollars(cost.totalEstimatedMicros);
  return (
    <Collapsible.Root
      className="run-cost-summary"
      data-run-disclosure="cost"
      open={open}
      onOpenChange={onOpenChange}
    >
      <section aria-label="Run cost summary">
        <div className="run-cost-line">
          <p>
            {unknown
              ? "Cost unknown"
              : `${settled ? "Charged" : "Estimated cost"} ${amount}`}
          </p>
          {cost.budgetMicros !== null ? (
            <p className="hint">
              Projected cost limit: {dollars(cost.budgetMicros)}
            </p>
          ) : null}
          <Collapsible.DefaultTrigger>
            Cost breakdown
          </Collapsible.DefaultTrigger>
        </div>
        {!open && unknown ? (
          <p className="hint" role="status">
            Some usage is missing. The final cost is unknown.
          </p>
        ) : null}
        {!open && !unknown && !settled && cost.status === "pending" ? (
          <p className="hint" role="status">
            Billing data is pending.
          </p>
        ) : null}
      </section>
      <Collapsible.DefaultPanel>
        <RunCostCard cost={cost} />
      </Collapsible.DefaultPanel>
    </Collapsible.Root>
  );
}

function RunCostCard({ cost }: { cost: CostReport }) {
  return (
    <section className="run-cost-card" aria-label="Run cost">
      <div>
        <h3>{cost.prepaid?.settledAt ? "Run charge" : "Run cost estimate"}</h3>
        <strong>
          {cost.prepaid?.settledAt
            ? dollars(cost.prepaid.chargedMicros || 0)
            : cost.meteringUnknown || cost.status === "incomplete"
              ? "Unknown"
              : dollars(cost.totalEstimatedMicros)}
        </strong>
        <p>
          {cost.prepaid?.settledAt
            ? "Paid from prepaid credits."
            : cost.meteringUnknown || cost.status === "incomplete"
              ? "Some usage is missing. The final cost is unknown."
              : cost.status === "pending"
                ? "Run or billing data is still pending."
                : "This is not an invoice charge."}
        </p>
      </div>
      <div>
        <p>
          {cost.model.payer === "lux"
            ? "Model use, paid by Lux"
            : cost.markupPercent
              ? `Model use, including ${cost.markupPercent}% markup`
              : "OpenAI, paid by you"}
          : {dollars(cost.model.estimatedMicros)}
        </p>
        <p>
          Worker, paid by {cost.worker.payer === "customer" ? "you" : "Lux"}:{" "}
          {dollars(cost.worker.estimatedMicros)}
        </p>
        {cost.sandbox?.estimatedMicros ? (
          <p>
            Hosted sandbox, paid by{" "}
            {cost.sandbox.payer === "lux" ? "Lux" : "you"}:{" "}
            {dollars(cost.sandbox.estimatedMicros)}
          </p>
        ) : null}
        <p>
          {cost.tokens.input.toLocaleString()} input tokens,{" "}
          {cost.tokens.cachedInput.toLocaleString()} cached input tokens,{" "}
          {cost.tokens.output.toLocaleString()} output tokens
        </p>
        {cost.budgetMicros !== null ? (
          <p>Projected cost limit: {dollars(cost.budgetMicros)}</p>
        ) : null}
        {cost.unknown
          .filter((item) => !item.startsWith("Provider bills"))
          .map((item) => (
            <p key={item}>{item}</p>
          ))}
      </div>
    </section>
  );
}

function RunDetails({ detail }: { detail: Detail }) {
  const { run } = detail;
  return (
    <div id="run-details" className="run-details">
      {detail.diagnostics ? (
        <RunDiagnosticsView diagnostics={detail.diagnostics} />
      ) : null}
      {detail.cost ? (
        <section>
          <h3>Cost records</h3>
          <p className="hint">
            Session totals and turn records describe the same model use. They
            are not added together. Worker values stay estimates. Provider bills
            cannot confirm a single run charge.
          </p>
          {detail.cost.workerAttempts.map((item) => (
            <p key={item.attemptId}>
              Worker attempt <code>{item.attemptId}</code>:{" "}
              {item.estimatedMicros === null
                ? "Cost unknown"
                : dollars(item.estimatedMicros)}{" "}
              · {item.chargedMinutes ?? "Pending"} charged minutes ·{" "}
              {item.size ?? "Size unknown"} ·{" "}
              {item.priceVersion ?? "Price unknown"}
            </p>
          ))}
          {detail.cost.modelUsage.map((item) => (
            <p key={`${item.sessionId}-${item.turnId ?? "session"}`}>
              {item.phase} {item.turnId ? "turn" : "session total"}{" "}
              <code>{item.turnId ?? item.sessionId}</code>:{" "}
              {item.estimatedMicros === null
                ? "Cost unknown"
                : dollars(item.estimatedMicros)}{" "}
              · {item.tokens.input ?? "?"} input,{" "}
              {item.tokens.cachedInput ?? "?"} cached,{" "}
              {item.tokens.output ?? "?"} output tokens ·{" "}
              {item.priceVersion ?? "Price unknown"}
            </p>
          ))}
        </section>
      ) : null}
      <section>
        <h3>Assignment and scope</h3>
        <Facts
          items={[
            ["Role", run.snapshot.agent.role],
            ["Started", date(run.createdAt)],
          ]}
        />
        <h3>Task</h3>
        <p>{run.snapshot.agent.task}</p>
        {run.snapshot.project.notes ? (
          <>
            <h3>Expected behavior</h3>
            <p>{run.snapshot.project.notes}</p>
          </>
        ) : null}
        <ContractGoals expectations={run.snapshot.agent.expectations} />
        {run.snapshot.agent.mode !== "vanilla" ? <h3>Test scope</h3> : null}
        {run.snapshot.agent.mode === "vanilla"
          ? null
          : run.snapshot.agent.rules.map((rule, index) => (
              <p key={`${rule.path}-${index}`}>
                <code className="scope">
                  {rule.methods.join(", ")} {rule.path}
                </code>
                <span className="sub">
                  {rule.purpose === "test" ? "Test" : "Support"} ·{" "}
                  {rule.effect === "session" ? "Session" : "Resource"}
                </span>
              </p>
            ))}
        {run.snapshot.agent.mode !== "vanilla" &&
        run.snapshot.agent.mcpTools.length ? (
          <>
            <h3>MCP tools</h3>
            {run.snapshot.agent.mcpTools.map((tool) => (
              <p className="scope" key={tool}>
                {tool}
              </p>
            ))}
          </>
        ) : null}
      </section>
      <section>
        <h3>Limits and usage</h3>
        <Facts
          items={[
            ...(run.snapshot.agent.mode === "vanilla"
              ? [
                  [
                    "Projected cost limit",
                    `$${(run.snapshot.agent.maxCostCents / 100).toFixed(2)}`,
                  ] as [string, string],
                ]
              : ([
                  [
                    "Actions used",
                    `${run.actions} / ${runLimits(run).actionLimit}`,
                  ],
                  ["Time limit", `${runLimits(run).minutes} minutes`],
                ] as [string, string][])),
            ...(detail.worker
              ? [
                  ["Reserved minutes", String(runLimits(run).minutes + 10)] as [
                    string,
                    string,
                  ],
                ]
              : []),
          ]}
        />
      </section>
      {run.vanillaResult ? (
        <section>
          <h3>Agent result</h3>
          <p className="prompt-text">{run.vanillaResult}</p>
        </section>
      ) : null}
      <section>
        <h3>Technical details</h3>
        <Facts
          items={[
            ["Model", run.model || "Not recorded"],
            ...(detail.sessionsStarted === undefined
              ? []
              : [
                  [
                    "Model sessions started",
                    `${detail.sessionsStarted}${run.sessionCreating ? " (another session awaits confirmation)" : ""}`,
                  ] as [string, string],
                ]),
            ...(detail.worker
              ? [
                  ["Worker", detail.worker.state] as [string, string],
                  ["Worker expiry", date(detail.worker.expires_at)] as [
                    string,
                    string,
                  ],
                ]
              : []),
            ["Phase", run.phase === "verify" ? "Verification" : "Exploration"],
            ["Clean passes", String(run.cleanPasses)],
          ]}
        />
        <Collapsible.Root>
          <Collapsible.DefaultTrigger>
            System prompts
          </Collapsible.DefaultTrigger>
          <Collapsible.DefaultPanel className="options-panel">
            {run.prompts ? (
              <>
                <h3>Explorer</h3>
                <p className="prompt-text">{run.prompts.explore}</p>
                <h3>Verifier</h3>
                <p className="prompt-text">{run.prompts.verify}</p>
              </>
            ) : (
              <p>Prompts not recorded.</p>
            )}
          </Collapsible.DefaultPanel>
        </Collapsible.Root>
      </section>
    </div>
  );
}

function RunOverview({
  detail,
  request,
  selectedFindingId,
  selectFinding,
  disclosures,
  setDisclosure,
}: {
  detail: Detail;
  request: RequestFn;
  selectedFindingId: string;
  selectFinding: (id: string) => void;
  disclosures: Record<string, boolean>;
  setDisclosure: (name: string, open: boolean) => void;
}) {
  const { run, findings, coverage, evidence } = detail;
  if (run.execution === "openai_hosted" && (run.nativeCheck || run.fixCheck)) {
    const source = run.nativeCheck || run.fixCheck!;
    return (
      <LayerCard className="panel">
        <h3>
          {run.snapshot.agent.nativeRegression || run.snapshot.agent.regression
            ? "Regression check"
            : "Fix check"}
        </h3>
        <StatusBadge
          value={
            run.fixResult?.status ||
            (terminalRun(run.state) ? "inconclusive" : "pending")
          }
        />
        <p>
          {run.nativeCheck?.expected || JSON.stringify(run.fixCheck!.assertion)}
        </p>
        <BackLink href={`#run/${source.sourceRunId}`}>Original run</BackLink>
      </LayerCard>
    );
  }
  if (run.fixCheck) {
    const comparison = run.fixResult?.comparison;
    return (
      <LayerCard className="panel">
        <h3>
          {run.snapshot.agent.regression
            ? "Regression test"
            : "Fix verification"}
        </h3>
        {run.stopReason ? (
          <p className="run-conclusion">{run.stopReason}</p>
        ) : null}
        <p>
          {run.snapshot.agent.regression ? (
            <StatusBadge value={regressionOutcome(run)} />
          ) : run.state === "completed" ? (
            (run.fixResult?.status || "open").replaceAll("_", " ")
          ) : (
            "Pending"
          )}
        </p>
        <p>Replays the saved test without model calls.</p>
        <p>
          {run.fixIndex || 0} / {run.fixCheck.steps.length} saved actions
          completed.
        </p>
        <h3>Assertion result</h3>
        <Facts
          items={[
            [
              "Field",
              {
                status: "Response status",
                body: "Response body",
                url: "URL",
                clipboard: "Clipboard",
              }[run.fixCheck.assertion.field],
            ],
            [
              "Check",
              {
                equals: "Equals",
                contains: "Contains",
                not_contains: "Does not contain",
              }[run.fixCheck.assertion.operator],
            ],
            [
              "Expected",
              comparison?.expected ?? String(run.fixCheck.assertion.value),
            ],
            [
              "Actual",
              comparison?.actual ??
                (run.fixResult ? "Not recorded" : "Not evaluated"),
            ],
          ]}
        />
        {comparison?.actualTruncated ? (
          <p>
            Actual value shows the first 2,000 characters. The assertion checked
            the complete value.
          </p>
        ) : null}
        <BackLink href={`#run/${run.fixCheck.sourceRunId}`}>
          Original finding and procedure
        </BackLink>
        {run.fixResult ? (
          <EvidenceList
            evidence={evidence.filter(
              (item) => item.id === run.fixResult?.evidenceId,
            )}
            request={request}
          />
        ) : null}
      </LayerCard>
    );
  }
  const severityOrder = { critical: 0, high: 1, medium: 2, low: 3 };
  const confirmed = findings
    .filter((finding) => finding.status === "confirmed")
    .toSorted(
      (left, right) =>
        severityOrder[left.severity] - severityOrder[right.severity],
    );
  const selected =
    confirmed.find((finding) => finding.id === selectedFindingId) ||
    confirmed[0];
  const suspected = findings.filter(
    (finding) => finding.status === "suspected",
  );
  const pending = findings.filter((finding) =>
    ["candidate", "unresolved"].includes(finding.status),
  );
  return (
    <div className="run-overview">
      {run.stopReason &&
      (!confirmed.length || ["failed", "blocked"].includes(run.state)) ? (
        <p className="run-conclusion">{run.stopReason}</p>
      ) : null}
      {confirmed.length ? (
        <div className="run-findings-workspace">
          <nav className="run-findings-list" aria-label="Run findings">
            {confirmed.map((finding) => (
              <Link
                key={finding.id}
                className="run-finding-option"
                data-finding-id={finding.id}
                href={`#finding/${finding.id}`}
                aria-current={selected?.id === finding.id ? "true" : undefined}
                onClick={(event) => {
                  if (
                    window.matchMedia("(min-width: 1100px)").matches &&
                    event.button === 0 &&
                    !event.metaKey &&
                    !event.ctrlKey &&
                    !event.shiftKey &&
                    !event.altKey
                  ) {
                    event.preventDefault();
                    selectFinding(finding.id);
                  }
                }}
              >
                <span>{finding.title}</span>
                <span className="hint">
                  {finding.severity.charAt(0).toUpperCase() +
                    finding.severity.slice(1)}{" "}
                  · Confirmed
                </span>
              </Link>
            ))}
          </nav>
          {selected ? (
            <section
              className="run-finding-detail"
              data-finding-id={selected.id}
              aria-label="Selected finding"
            >
              <h3>{selected.title}</h3>
              <FindingContent
                finding={selected}
                evidence={evidence}
                evidenceExpired={detail.evidenceExpired}
              />
              <Link
                className="finding-full-report"
                href={`#finding/${selected.id}`}
              >
                Open full report
              </Link>
            </section>
          ) : null}
          <div className="run-findings-mobile">
            {confirmed.map((finding) => (
              <FindingSummaryCard
                key={finding.id}
                finding={finding}
                detail={detail}
              />
            ))}
          </div>
        </div>
      ) : null}
      {suspected.length || pending.length ? (
        <Collapsible.Root
          className="run-disclosure"
          data-run-disclosure="observations"
          open={disclosures.observations || false}
          onOpenChange={(open) => setDisclosure("observations", open)}
        >
          <Collapsible.DefaultTrigger>
            {suspected.length + pending.length}{" "}
            {suspected.length + pending.length === 1
              ? "observation"
              : "observations"}{" "}
            awaiting verification
          </Collapsible.DefaultTrigger>
          <Collapsible.DefaultPanel>
            {[...suspected, ...pending].map((finding) => (
              <FindingSummaryCard
                key={finding.id}
                finding={finding}
                detail={detail}
              />
            ))}
          </Collapsible.DefaultPanel>
        </Collapsible.Root>
      ) : null}
      {findings.some((f) => f.status === "duplicate") ? (
        <Collapsible.Root className="run-disclosure">
          <Collapsible.DefaultTrigger>
            Known bugs observed again
          </Collapsible.DefaultTrigger>
          <Collapsible.DefaultPanel className="options-panel">
            {findings
              .filter((f) => f.status === "duplicate")
              .map((f) => (
                <p key={f.id}>
                  <Link href={`#finding/${f.id}`}>{f.title}</Link>
                  {f.regressionOf
                    ? " · Bug returned after a fix"
                    : " · Linked to an existing bug"}
                </p>
              ))}
          </Collapsible.DefaultPanel>
        </Collapsible.Root>
      ) : null}
      {!terminalRun(run.state) ? (
        <RunProgress detail={detail} request={request} />
      ) : null}
      {coverage.length ? (
        <Collapsible.Root
          className="coverage-checks run-disclosure"
          data-run-disclosure="checks"
          open={disclosures.checks || false}
          onOpenChange={(open) => setDisclosure("checks", open)}
        >
          <Collapsible.DefaultTrigger>
            Checks ({coverage.length})
          </Collapsible.DefaultTrigger>
          <Collapsible.DefaultPanel className="plain-panel">
            {coverage.length ? (
              coverage.map((item) => (
                <Collapsible.Root className="check-disclosure" key={item.id}>
                  <Collapsible.DefaultTrigger>
                    <span className="coverage-check">
                      <strong>{item.description}</strong>
                      <StatusBadge value={item.status} />
                    </span>
                  </Collapsible.DefaultTrigger>
                  <Collapsible.DefaultPanel className="options-panel">
                    {item.evidenceIds.length ? (
                      <EvidenceList
                        evidence={evidence.filter((entry) =>
                          item.evidenceIds.includes(entry.id),
                        )}
                        request={request}
                      />
                    ) : (
                      <p>
                        {item.status === "planned"
                          ? "This check has not run yet."
                          : "No evidence saved for this check."}
                      </p>
                    )}
                  </Collapsible.DefaultPanel>
                </Collapsible.Root>
              ))
            ) : (
              <p>No checks recorded.</p>
            )}
          </Collapsible.DefaultPanel>
        </Collapsible.Root>
      ) : null}
    </div>
  );
}

function cleanupNeedsAttention(detail: Detail) {
  return (
    detail.resources.some(
      (resource) =>
        resource.state === "failed" ||
        (terminalRun(detail.run.state) && resource.state !== "complete"),
    ) || detail.worker?.state === "blocked"
  );
}

function RunCleanup({
  detail,
  open: savedOpen,
  onOpenChange,
}: {
  detail: Detail;
  open?: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { run, resources } = detail;
  const attention = cleanupNeedsAttention(detail);
  const open = savedOpen ?? attention;
  const previousAttention = useRef(attention);
  useEffect(() => {
    if (attention && (!previousAttention.current || savedOpen === undefined))
      onOpenChange(true);
    previousAttention.current = attention;
  }, [attention, onOpenChange, savedOpen]);
  const resourceCleanup = resources.filter(
    (resource) => resource.state !== "complete",
  );
  const lifecycleCleanup =
    !terminalRun(run.state) ||
    Boolean(detail.worker && detail.worker.state !== "retired");
  const cleanupStatus =
    resources.some((resource) => resource.state === "failed") ||
    detail.worker?.state === "blocked"
      ? "Needs attention"
      : resourceCleanup.length || lifecycleCleanup
        ? "Pending"
        : "Complete";
  return (
    <Collapsible.Root
      className="run-disclosure cleanup-disclosure"
      data-run-disclosure="cleanup"
      open={open}
      onOpenChange={onOpenChange}
    >
      <Collapsible.DefaultTrigger>
        Cleanup {cleanupStatus.toLowerCase()}
        {resourceCleanup.length ? ` · ${resourceCleanup.length} pending` : ""}
      </Collapsible.DefaultTrigger>
      <Collapsible.DefaultPanel className="options-panel">
        {detail.worker ? (
          <p>
            Worker allocation: {detail.worker.state}.{" "}
            {detail.worker.error || ""}
          </p>
        ) : null}
        {resources.length ? (
          resources.map((resource) => (
            <LayerCard key={resource.id} className="finding">
              <div className="cleanup-resource-heading">
                <h3>{resource.label}</h3>
                <StatusBadge value={resource.state} />
              </div>
              <p className="resource-url">
                {resource.method} {resource.url}
              </p>
              <p>
                {resource.error ||
                  (resource.state === "complete"
                    ? "Removal confirmed."
                    : "Removal must be confirmed.")}
              </p>
            </LayerCard>
          ))
        ) : (
          <p>No resources to clean up.</p>
        )}
      </Collapsible.DefaultPanel>
    </Collapsible.Root>
  );
}

function copyFindingReport(
  finding: Finding,
  notify: (message: string) => void,
) {
  return navigator.clipboard
    .writeText(
      [
        finding.title,
        finding.impact ? `Impact: ${finding.impact}` : "",
        `Expected: ${finding.expected}`,
        `Actual: ${finding.actual}`,
        `Surface: ${finding.surface}`,
        `Steps: ${finding.steps}`,
        finding.suggestedFix ? `Suggested fix: ${finding.suggestedFix}` : "",
        `Verification: ${finding.verification || "Pending"}`,
      ]
        .filter(Boolean)
        .join("\n\n"),
    )
    .then(() => notify("Bug report copied."))
    .catch(() => notify("The browser did not permit clipboard access."));
}

function FindingAttachments({
  finding,
  evidence,
  request,
  refresh,
}: {
  finding: Finding;
  evidence: Evidence[];
  request: RequestFn;
  refresh: () => Promise<void>;
}) {
  const [attachments, setAttachments] = useState(
    () => finding.reportAttachments ?? [],
  );
  const [status, setStatus] = useState("");
  const options = evidence.flatMap((item) => [
    ...(item.observation.hasScreenshot || item.observation.screenshot
      ? [{ item, kind: "screenshot" as const }]
      : []),
    ...(["http", "browser_network"].includes(item.kind)
      ? [{ item, kind: "network" as const }]
      : []),
  ]);
  const toggle = (
    evidenceId: string,
    kind: "screenshot" | "network",
    checked: boolean,
  ) =>
    setAttachments((current) =>
      checked
        ? [
            ...current.filter(
              (item) => !(item.evidenceId === evidenceId && item.kind === kind),
            ),
            { evidenceId, kind },
          ]
        : current.filter(
            (item) => !(item.evidenceId === evidenceId && item.kind === kind),
          ),
    );
  const save = async () => {
    setStatus("");
    try {
      await request(`/api/findings/${finding.id}/attachments`, "PUT", {
        attachments,
      });
      setStatus("Attachments saved.");
      await refresh();
    } catch (cause) {
      setStatus(
        cause instanceof Error
          ? cause.message
          : "Attachments could not be saved.",
      );
    }
  };
  return (
    <Collapsible.Root className="report-attachments">
      <Collapsible.DefaultTrigger>
        Report attachments
      </Collapsible.DefaultTrigger>
      <Collapsible.DefaultPanel className="attachment-options">
        <p>
          Select up to 10 records. Network attachments contain only the method,
          URL path, status, and time. Review screenshots for private content
          before selection.
        </p>
        {options.length ? (
          options.map(({ item, kind }) => (
            <div key={`${item.id}-${kind}`}>
              <Checkbox
                label={`${kind === "screenshot" ? "Screenshot" : "Network record"} · ${item.action.method || ""} ${item.observation.url || ""} · ${date(item.createdAt)}`}
                checked={attachments.some(
                  (attachment) =>
                    attachment.evidenceId === item.id &&
                    attachment.kind === kind,
                )}
                onCheckedChange={(checked) => toggle(item.id, kind, checked)}
              />
              {kind === "screenshot" ? (
                <Link
                  href={`/api/evidence/${item.id}/screenshot`}
                  target="_blank"
                  rel="noopener"
                >
                  View private screenshot
                </Link>
              ) : null}
            </div>
          ))
        ) : (
          <p>No screenshots or network records saved.</p>
        )}
        <div className="actions">
          <Button variant="secondary" onClick={() => void save()}>
            Save attachments
          </Button>
          <span role="status">{status}</span>
        </div>
      </Collapsible.DefaultPanel>
    </Collapsible.Root>
  );
}

function FindingSummaryCard({
  finding,
  detail,
}: {
  finding: Finding;
  detail: Detail;
}) {
  return (
    <section className="finding-summary" data-finding-id={finding.id}>
      <div className="finding-summary-heading">
        <h3>
          <Link href={`#finding/${finding.id}`}>{finding.title}</Link>
        </h3>
        <StatusBadge value={finding.severity} />
        {finding.status === "suspected" ? (
          <StatusBadge value="suspected" />
        ) : null}
      </div>
      <p>{finding.impact || finding.actual}</p>
      <FindingEvidence
        finding={finding}
        evidence={detail.evidence}
        expired={detail.evidenceExpired}
      />
      <div className="finding-summary-footer">
        <span className="hint">
          {finding.status === "confirmed"
            ? "Confirmed"
            : "Awaiting verification"}
        </span>
        <Link className="finding-review-link" href={`#finding/${finding.id}`}>
          Review finding
        </Link>
      </div>
    </section>
  );
}

// Compact trace adapted from https://www.beautifului.dev/r/thinking-state.json.
// Show saved events only; no simulated progress.
function RunProgress({
  detail,
  request,
}: {
  detail: Detail;
  request: RequestFn;
}) {
  const events = [...detail.events].reverse();
  const latest = events[0];
  const active =
    !terminalRun(detail.run.state) && detail.run.state !== "paused";
  return (
    <LayerCard
      className="run-progress"
      role="region"
      aria-label="Latest activity"
    >
      <h3>{active ? <Loader /> : null} Latest activity</h3>
      <div aria-live="polite" aria-atomic="true">
        {latest ? (
          <ActivityEntry
            key={latest.id}
            event={latest}
            detail={detail}
            request={request}
          />
        ) : (
          <p>
            {detail.run.state === "queued"
              ? "Waiting for the agent to start."
              : "No activity recorded yet."}
          </p>
        )}
      </div>
      {events.length > 1 ? (
        <Collapsible.Root>
          <Collapsible.DefaultTrigger>
            Earlier activity ({events.length - 1})
          </Collapsible.DefaultTrigger>
          <Collapsible.DefaultPanel className="activity-history">
            {events.slice(1).map((event) => (
              <ActivityEntry
                key={event.id}
                event={event}
                detail={detail}
                request={request}
              />
            ))}
          </Collapsible.DefaultPanel>
        </Collapsible.Root>
      ) : null}
    </LayerCard>
  );
}

function ActivityView({
  detail,
  request,
}: {
  detail: Detail;
  request: RequestFn;
}) {
  if (!detail.events.length) return <Empty title="No activity yet" />;
  const groups: Activity[][] = [];
  const routine = (event: Activity) =>
    event.details?.outcome !== "failed" &&
    (event.details?.tool === "browser" ||
      event.details?.tool === "http_request" ||
      event.message.startsWith("Browser action ("));
  for (const event of [...detail.events].reverse()) {
    const previous = groups.at(-1);
    if (routine(event) && previous?.length && routine(previous[0]!)) {
      previous.push(event);
    } else {
      groups.push([event]);
    }
  }
  return (
    <LayerCard className="feed">
      {groups.map((group) =>
        group.length > 1 && routine(group[0]!) ? (
          <Collapsible.Root
            key={group[0]!.id}
            className="activity-action-group"
          >
            <Collapsible.DefaultTrigger>
              {group.length} browser and network actions ·{" "}
              {new Date(group[0]!.createdAt).toLocaleTimeString([], {
                hour: "2-digit",
                minute: "2-digit",
              })}
            </Collapsible.DefaultTrigger>
            <Collapsible.DefaultPanel>
              {group.map((event) => (
                <ActivityEntry
                  key={event.id}
                  event={event}
                  detail={detail}
                  request={request}
                />
              ))}
            </Collapsible.DefaultPanel>
          </Collapsible.Root>
        ) : (
          <ActivityEntry
            key={group[0]!.id}
            event={group[0]!}
            detail={detail}
            request={request}
          />
        ),
      )}
    </LayerCard>
  );
}

function ActivityEntry({
  event,
  detail,
  request,
}: {
  event: Activity;
  detail: Detail;
  request: RequestFn;
}) {
  return (
    <div className="event">
      <time>
        {new Date(event.createdAt).toLocaleTimeString([], {
          hour: "2-digit",
          minute: "2-digit",
        })}
      </time>
      <div className="event-content">
        <span>
          {event.message === "coverage completed."
            ? "Test plan updated (legacy event)."
            : event.message}
        </span>
        {event.details ? (
          <Collapsible.Root>
            <Collapsible.DefaultTrigger>
              {event.details.evidenceIds.length ? "View evidence" : "Details"}
            </Collapsible.DefaultTrigger>
            <Collapsible.DefaultPanel className="event-details">
              {event.details.description ? (
                <p>{event.details.description}</p>
              ) : null}
              {event.details.coverageStatus ? (
                <p>
                  Status at this time:{" "}
                  <StatusBadge value={event.details.coverageStatus} />
                </p>
              ) : null}
              {event.details.coverageStatus === "planned" ? (
                <p>This is a planned check, not a completed test.</p>
              ) : null}
              {event.details.evidenceIds.length ? (
                <EvidenceList
                  evidence={detail.evidence.filter((item) =>
                    event.details!.evidenceIds.includes(item.id),
                  )}
                  request={request}
                />
              ) : (
                <p>No evidence attached to this event.</p>
              )}
              <Collapsible.Root>
                <Collapsible.DefaultTrigger>
                  Technical details
                </Collapsible.DefaultTrigger>
                <Collapsible.DefaultPanel>
                  <pre>{JSON.stringify(event.details, null, 2)}</pre>
                </Collapsible.DefaultPanel>
              </Collapsible.Root>
            </Collapsible.DefaultPanel>
          </Collapsible.Root>
        ) : event.message === "coverage completed." ? (
          <p className="hint">
            This entry records a successful tool call, not a passed test.
            Details were not saved.
          </p>
        ) : null}
      </div>
    </div>
  );
}

type EvidenceFilter = "linked" | "browser" | "network" | "all";

function RunEvidenceView({
  detail,
  request,
}: {
  detail: Detail;
  request: RequestFn;
}) {
  const linkedIds = new Set(
    detail.findings.flatMap((finding) => finding.evidenceIds),
  );
  const [filter, setFilter] = useState<EvidenceFilter>(
    linkedIds.size ? "linked" : "all",
  );
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const records = detail.evidence.filter((item) => {
    if (item.kind === "trace") return false;
    if (filter === "linked" && !linkedIds.has(item.id)) return false;
    if (filter === "browser" && item.kind !== "browser") return false;
    if (
      filter === "network" &&
      !["http", "browser_network"].includes(item.kind)
    )
      return false;
    const query = search.trim().toLowerCase();
    return (
      !query ||
      `${item.action.method || ""} ${item.action.action || ""} ${item.action.program || ""} ${item.observation.url || ""} ${item.observation.status || ""}`
        .toLowerCase()
        .includes(query)
    );
  });
  const perPage = 30;
  const current = Math.min(
    page,
    Math.max(1, Math.ceil(records.length / perPage)),
  );
  const setCurrentFilter = (next: EvidenceFilter) => {
    setFilter(next);
    setPage(1);
  };
  return (
    <section className="run-evidence" aria-label="Run evidence">
      <div className="evidence-toolbar">
        <div
          className="evidence-filters"
          role="group"
          aria-label="Evidence type"
        >
          {(
            [
              ["linked", "Linked to findings"],
              ["browser", "Browser actions"],
              ["network", "Network"],
              ["all", "All records"],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              aria-pressed={filter === value}
              onClick={() => setCurrentFilter(value)}
            >
              {label}
            </button>
          ))}
        </div>
        <Input
          aria-label="Search evidence"
          type="search"
          value={search}
          onValueChange={(value) => {
            setSearch(value);
            setPage(1);
          }}
          placeholder="Search evidence"
        />
      </div>
      <p className="evidence-count">
        {records.length} {records.length === 1 ? "record" : "records"}
      </p>
      {records.length ? (
        <div className="evidence-table">
          <div className="evidence-table-head" aria-hidden="true">
            <span>Action</span>
            <span>Page or endpoint</span>
            <span>Result</span>
            <span>Phase and time</span>
          </div>
          <EvidenceList
            evidence={records.slice((current - 1) * perPage, current * perPage)}
            request={request}
            tableRows
          />
          {records.length > perPage ? (
            <Pagination
              page={current}
              perPage={perPage}
              totalCount={records.length}
              setPage={setPage}
              controls="simple"
            />
          ) : null}
        </div>
      ) : (
        <p>No evidence matches this filter.</p>
      )}
    </section>
  );
}

function EvidenceList({
  evidence,
  request,
  defaultOpen = false,
  tableRows = false,
}: {
  evidence: Evidence[];
  request: RequestFn;
  defaultOpen?: boolean;
  tableRows?: boolean;
}) {
  if (!evidence.length) return <p>No evidence yet.</p>;
  return (
    <div className="evidence-list">
      {evidence.map((item) => (
        <EvidenceCard
          key={item.id}
          evidence={item}
          request={request}
          defaultOpen={defaultOpen}
          tableRow={tableRows}
        />
      ))}
    </div>
  );
}

function EvidenceCard({
  evidence,
  request,
  defaultOpen = false,
  tableRow = false,
}: {
  evidence: Evidence;
  request: RequestFn;
  defaultOpen?: boolean;
  tableRow?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [loaded, setLoaded] = useState<Evidence>();
  const [error, setError] = useState("");
  useEffect(() => {
    if (!open || loaded || error) return;
    request<Evidence>(`/api/evidence/${evidence.id}`)
      .then(setLoaded)
      .catch((cause) =>
        setError(
          cause instanceof Error
            ? cause.message
            : "Evidence could not be loaded.",
        ),
      );
  }, [error, evidence.id, loaded, open, request]);
  const observation = loaded
    ? (({ screenshot: _screenshot, ...value }) => value)(loaded.observation)
    : undefined;
  const facts = describeEvidence(loaded || evidence);
  const contractChecks = (loaded || evidence).observation.contractChecks;
  return (
    <Collapsible.Root open={open} onOpenChange={setOpen}>
      <Collapsible.DefaultTrigger>
        <span
          className={`evidence-summary${tableRow ? " evidence-summary-row" : ""}`}
        >
          <span className="scope">
            {facts.action} {tableRow ? null : facts.target}
          </span>
          {tableRow ? (
            <span className="evidence-url" title={evidence.observation.url}>
              {facts.target}
            </span>
          ) : null}
          {facts.result && (tableRow || !open) ? (
            <span className={tableRow ? "evidence-result" : "sub"}>
              {facts.result}
            </span>
          ) : null}
          {tableRow ? (
            <span className="evidence-date">
              {evidence.phase} · {date(evidence.createdAt)}
            </span>
          ) : null}
        </span>
      </Collapsible.DefaultTrigger>
      <Collapsible.DefaultPanel className="trace-detail">
        {error ? (
          <p className="form-error">{error}</p>
        ) : loaded ? (
          <>
            {facts.result ? <Facts items={[["Result", facts.result]]} /> : null}
            {loaded.observation.url &&
            loaded.observation.url !== facts.target ? (
              <Facts items={[["Page", loaded.observation.url]]} />
            ) : null}
            {contractChecks?.length ? (
              <section
                className="contract-checks"
                aria-label="OpenAPI contract checks"
              >
                <h3>OpenAPI contract checks</h3>
                {contractChecks.map((check, index) => (
                  <div
                    key={`${check.source.name}-${check.source.location}-${index}`}
                  >
                    <strong>
                      {check.result === "mismatch"
                        ? "Possible contract mismatch"
                        : check.result === "partial"
                          ? "Contract partly checked"
                          : "Response matches the selected contract"}
                    </strong>
                    {check.issues.map((issue, position) => (
                      <p key={`${issue.location}-${position}`}>
                        {issue.message} Source: {check.source.name},{" "}
                        {issue.location}
                      </p>
                    ))}
                    {!check.issues.length ? (
                      <p>
                        Source: {check.source.name}, {check.source.location}
                      </p>
                    ) : null}
                  </div>
                ))}
              </section>
            ) : null}
            <Collapsible.Root>
              <Collapsible.DefaultTrigger>
                Technical details
              </Collapsible.DefaultTrigger>
              <Collapsible.DefaultPanel>
                <JsonCodeBlock label="Inputs" value={loaded.action} />
                <JsonCodeBlock label="Result" value={observation} />
              </Collapsible.DefaultPanel>
            </Collapsible.Root>
            {loaded.observation.screenshot ? (
              <Link
                href={`/api/evidence/${loaded.id}/screenshot`}
                target="_blank"
                rel="noopener"
              >
                View private screenshot
              </Link>
            ) : null}
          </>
        ) : (
          <div className="loading-line">
            <Loader /> Loading evidence…
          </div>
        )}
      </Collapsible.DefaultPanel>
    </Collapsible.Root>
  );
}

function JsonCodeBlock({ label, value }: { label: string; value: unknown }) {
  const [copyStatus, setCopyStatus] = useState("");
  const code = JSON.stringify(value, null, 2);
  return (
    <div className="json-code-block">
      <div className="json-code-heading">
        <h3>{label}</h3>
        <Button
          variant="secondary"
          onClick={() =>
            void navigator.clipboard
              .writeText(code)
              .then(() => setCopyStatus("Copied"))
              .catch(() => setCopyStatus("Copy failed"))
          }
        >
          Copy {label.toLowerCase()}
        </Button>
        <span role="status">{copyStatus}</span>
      </div>
      <pre>{code}</pre>
    </div>
  );
}

function MessageForm({
  run,
  request,
  act,
  notify,
}: {
  run: Run;
  request: RequestFn;
  act: (action: () => Promise<void>) => Promise<void>;
  notify: (message: string) => void;
}) {
  const [message, setMessage] = useState("");
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    await act(async () => {
      await request(`/api/runs/${run.id}/control`, "POST", {
        command: "message",
        message,
      });
      setMessage("");
      notify("Instruction sent.");
    });
  };
  return (
    <form
      id="message-form"
      className="message-form"
      onSubmit={(event) => void submit(event)}
    >
      <Input
        aria-label="Instructions for agent"
        required
        maxLength={10000}
        value={message}
        onValueChange={setMessage}
        placeholder="Guide the agent within its current scope"
      />
      <Button type="submit">Send</Button>
    </form>
  );
}

function Facts({ items }: { items: [string, string][] }) {
  return (
    <dl className="facts">
      {items.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd className={label === "Surface" ? "scope" : undefined}>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function BackLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Link className="back" href={href}>
      <CaretLeftIcon /> {children}
    </Link>
  );
}
