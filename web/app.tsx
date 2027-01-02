"use client";
import { MarkBenchmark } from "./mark-benchmark.tsx";
import { adminRequest } from "./admin-form.tsx";
import type { BenchmarkMark } from "../src/benchmarks.ts";
import { navigationItems } from "./navigation-items.ts";
import { Readout } from "./uiarc/animated-counter/animated-counter";
import { FindingActivity } from "./finding-activity";
import { createPortal } from "react-dom";
import { RunFindings, RunSeverity } from "./run-findings.tsx";
import { InfoIcon } from "./icons.tsx";
import { InlineId, VisibleSidebarProject } from "./ui";
import { ProjectDetail, openDetail, backToList } from "./settings-detail";

import {
  creditsModel,
  creditsOffered,
  keyMissing,
  ScheduleCredits,
  ScheduleKey,
  type OpenProviderKeys,
} from "./schedule/schedule-key.tsx";
import { openWorkspace, searchPath, workspaceApi } from "./workspace-api.ts";
import {
  isSearchPath,
  pagePath,
  sharedFindingPath,
  clearConnectionResult,
  takeConnectionRestart,
} from "../src/page-address.ts";
import { followPagePaths } from "./page-paths.ts";
import {
  dashboardAddress,
  dashboardHash,
  hasPageHash,
  replaceAddress,
  runEntry,
} from "./address.ts";
import { findingHref } from "./finding-address.ts";
import {
  agentLatestKey,
  EarlyReads,
  keptPagesOf,
  latestResultRun,
  findingPath,
  findingReads,
  readsOnly,
  repairsPath,
  rememberedFinding,
  runPath,
  runResultsPath,
  verificationPath,
} from "./early-reads.ts";
import { readFindingTeam } from "./finding-team.ts";
import { NewRunMenu } from "./new-run-menu.tsx";
import {
  savedColorScheme,
  setColorScheme,
  useColorScheme,
} from "./color-scheme.ts";
import { admissionDescription, admissionWait } from "../src/admission-view.ts";
import { selectWorkspace } from "./workspace-selection.ts";
import {
  useWorkspaceList,
  workspaceName,
  WorkspaceMenu,
} from "./workspace-switcher.tsx";
import { PersonalMenu } from "./personal-menu.tsx";
import { SettingsScope, scopedPages, scopeRoute } from "./settings-scope.tsx";
import { WorkspaceSettingsPage } from "./workspace-settings.tsx";
import { isNotABugState } from "../src/finding-decision.ts";
import { runDuration } from "../src/run-cost-copy.ts";

import { reportBrowserError } from "./browser-diagnostics.ts";
import { renewSession } from "./session-renewal.ts";
import { isFindingSnoozed } from "../src/finding-snooze-status.ts";

import {
  scheduleCreditsShort,
  scheduleEnabled,
  scheduleKeyRequired,
  scheduleKeyRefused,
} from "../src/schedule-limits.ts";
import {
  agentListGroup,
  agentListGroups,
  plannedScheduleStop,
  runOutcome as listRunOutcome,
  statusRun,
  type AgentListGroup,
  type RunOutcome,
} from "../src/agent-status.ts";
import { repeatBugFinding } from "../src/bug-suggestions.ts";
import { sortAgents, type AgentStatus } from "../src/agent-order.ts";

import { runFinished } from "../src/run-transitions.ts";
import { mergeRunDetail, newestRunRecord } from "../src/run-detail-updates.ts";

import {
  AgentColumns,
  useAgentDeployments,
  AgentOrganizationControls,
  AgentState,
  nextAgentRun,
  type AgentListOrder,
} from "./agent-table.tsx";
import {
  HistoryProvider,
  PagedHistory,
  HistorySelect,
  useEarlyHistory,
} from "./history.tsx";

import {
  MODELS,
  PROVIDERS,
  runModel,
  modelProvider,
  type ModelId,
  type ProviderId,
} from "../src/models.ts";
import { EXECUTIONS } from "../src/execution.ts";
import { useWorkspaceNavigation } from "./workspace-navigation.ts";
import {
  FindingCheck,
  FindingContent,
  FindingResolutionBadge,
  FindingSolution,
  FindingOutcome,
} from "./finding-content.tsx";
import { FindingFixStatus } from "./finding-fix-status.tsx";
import { FindingTagList, FindingTagsField } from "./finding-tags.tsx";
import { copyFindingReport, webUrl } from "./finding-links.tsx";
import { FindingSource } from "./finding-code.tsx";
import {
  FindingEvidence,
  FindingLog,
  findingEvidenceItem,
} from "./finding-evidence.tsx";
import { TYPES as searchOptions } from "./search-types.ts";
import {
  historyStates,
  historyTypes,
  historyResults,
  historyType,
  historyResult,
  matchesRunHistory,
  type RunHistoryFilters,
} from "../src/run-history.ts";
import { elapsedRun, runBounds } from "./run-history.ts";
import { RefreshIcon, FilterIcon } from "./icons.tsx";
import {
  FindingListPlaceholder,
  FindingRowsPlaceholder,
} from "./finding-list-placeholder.tsx";
import {
  FindingPlaceholder,
  ScreenshotPlaceholder,
} from "./finding-placeholder.tsx";
import { Button as ArcButton } from "./arc/button.tsx";
import { EmptyState as ArcEmptyState } from "./arc/empty-state.tsx";
import { Input as ArcInput } from "./arc/field.tsx";
import { Menu } from "./arc/menu.tsx";
import { Popover } from "./arc/popover.tsx";
import { Select as ArcSelect } from "./arc/select.tsx";
import {
  Suspense,
  use,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ComponentType,
  type ComponentProps,
  type ReactNode,
  type ReactElement,
  type RefObject,
  useSyncExternalStore,
  type MouseEvent,
} from "react";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Collapsible } from "./ui.tsx";
import { CloseButton } from "./dialog/dialog.tsx";
import { RetryButton } from "./read-error.tsx";
import { describeCron, zoneLabel } from "./schedule/schedule-form.ts";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { DropdownMenu } from "@cloudflare/kumo/components/dropdown";
import { Empty } from "@cloudflare/kumo/components/empty";
import { Input } from "@cloudflare/kumo/components/input";
import { LayerCard } from "@cloudflare/kumo/components/layer-card";
import { Link } from "@cloudflare/kumo/components/link";
import { Loader } from "@cloudflare/kumo/components/loader";
import { Pagination } from "@cloudflare/kumo/components/pagination";
import { Select } from "@cloudflare/kumo/components/select";
import { Sidebar, useSidebar } from "@cloudflare/kumo/components/sidebar";
import {
  CloseIcon,
  WarningIcon,
  ActivityIcon,
  CommandIcon,
  DownloadIcon,
  FoldIcon,
  LinkIcon,
  RecheckIcon,
  UserPlusIcon,
  VerifyFixIcon,
  PreviousIcon,
  NextIcon,
  BillingIcon,
  SettingsIcon,
  BugIcon,
  FolderIcon,
  KeyIcon,
  HistoryIcon,
  SearchIcon,
  AppIcon,
  PlusIcon,
  AgentIcon,
  TokenIcon,
  StopIcon,
  ConnectionIcon,
  EditIcon,
  MoreIcon,
  DownIcon,
  MoveDownIcon,
  MoveUpIcon,
  ArchiveIcon,
  RestoreIcon,
  OpenIcon,
  PlayIcon,
  TrashIcon,
  CopyIcon,
  ServiceLogo,
  CheckIcon,
} from "./icons.tsx";
import { regressionOutcome } from "../src/regression-result.ts";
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
import {
  projectRepository,
  runningApps,
  targetName,
  writtenTask,
} from "../src/repository-address.ts";
import type { Confirmation } from "./dialogs.tsx";
import type { EditorState } from "./editor.tsx";
import {
  newBugCounts,
  repeatBugCounts,
  describeEvidence,
  date,
  dayLabel,
  timeOfDay,
  relativeDate,
  dollars,
  exactDollars,
  navigate,
  routeFromLocation,
  terminalRun,
  waitingRuns,
  weekDays,
  testsSite,
  scopePurposeLabels,
  scopeEffectLabels,
  type Detail,
  type RunResults,
  type CostReport,
  type FindingQueueDetail,
  type FindingQueueHistoryItem,
  type RequestFn,
  type Route,
  type RunSummary,
  type FindingSummary,
  type State,
  type WebhookStatus,
} from "./model.ts";
import { isDefaultScope } from "../src/scope-rules.ts";
import { EvidenceBody, Facts } from "./evidence-detail.tsx";
import { RunLogs, runLogHref } from "./run-logs.tsx";
import {
  EmptyState,
  FilterTabs,
  Disclosure,
  ControlTooltip,
  IconLabelButton,
  SpendMeter,
  StatusBadge,
  SessionNotice,
  RunButton,
  SettingsList,
  SettingsRow,
  containTabFocus,
  useInertBackground,
  useClientReady,
  useMediaQuery,
  type RunStartPhase,
  type RunStartProgress,
} from "./ui.tsx";
import { DialogFrame } from "./dialog/dialog.tsx";

import { QuickStart } from "./quickstart.tsx";
import { FirstInvestigation } from "./first-investigation.tsx";
import { connectGithub } from "./connect-github.ts";
import type { RepositoryChoice } from "./repository-picker.tsx";

import { DeferredContent, lazy, loadOnce } from "./deferred.tsx";
import { editorTitle } from "./editor-title.ts";
import {
  forgetFindingView,
  openFindingsRoute,
  projectHref,
  projectInAddress,
  findingListHref,
} from "./finding-view-memory.ts";
import { FindingCrumbs } from "./finding-crumbs.tsx";
import { findingAge, findingState } from "./finding-list.tsx";
import { pageKey } from "./page-keys.ts";
import { lastSearchHref } from "./last-search.ts";
import type { LinearActions } from "./linear.tsx";
import { FindingStateMark } from "./finding-state-mark.tsx";
import { SeverityMark } from "./severity-mark.tsx";
import {
  AutomaticFixesPlaceholder,
  FixPanelPlaceholder,
} from "./repairs-placeholder.tsx";
import {
  Pending,
  Placeholder,
  PlaceholderButton,
  PlaceholderRows,
  SlowNotice,
  handOver,
  keepServerPlaceholders,
  useHandover,
  useSlow,
  Waiting,
} from "./loading.tsx";
import { leaveFor } from "./leave.ts";
import { CheckTests } from "./check-tests.tsx";
import { onPageReturn, pageAttended } from "./attention.ts";

type DetailParts = typeof import("./detail-parts.ts");
const detailParts = loadOnce<DetailParts>(() => import("./detail-parts.ts"));
// DetailPage waits for the chunk once; after that each part renders at once,
// so opening a menu or panel never swaps the page back to its skeleton.
function detailPart<P extends object>(
  pick: (parts: DetailParts) => ComponentType<P>,
) {
  return function DetailPart(props: P) {
    const Part = pick(use(detailParts()));
    return <Part {...props} />;
  };
}
const AgentLatestResult = detailPart((m) => m.AgentLatestResult);
const GeneratedFiles = detailPart((m) => m.GeneratedFiles);
const PauseButton = detailPart((m) => m.PauseButton);
const RunBudgetRecovery = detailPart((m) => m.RunBudgetRecovery);
const RunDiagnosticsView = detailPart((m) => m.RunDiagnosticsView);
const VerificationTimeDefault = detailPart((m) => m.VerificationTimeDefault);
const VerifyFindingDialog = detailPart((m) => m.VerifyFindingDialog);
const VerificationSettings = detailPart((m) => m.VerificationSettings);
const AdvancedCommandDialog = lazy(() =>
  import("./advanced-command.tsx").then((m) => ({
    default: m.AdvancedCommandDialog,
  })),
);
const FindingGithubIssueDialog = lazy(() =>
  import("./finding-github-issue.tsx").then((m) => ({
    default: m.FindingGithubIssueDialog,
  })),
);
const FindingNoteDialog = lazy(() =>
  import("./finding-note.tsx").then((m) => ({ default: m.FindingNoteDialog })),
);
const FindingSnoozeDialog = lazy(() =>
  import("./finding-snooze.tsx").then((m) => ({
    default: m.FindingSnoozeDialog,
  })),
);

const loadMembers = () => import("./workspace-members.tsx");
const WorkspaceMembers = lazy(() =>
  loadMembers().then((m) => ({
    default: m.WorkspaceMembers,
  })),
);
const loadManagement = () => import("./workspace-management.tsx");
const WorkspaceRename = lazy(() =>
  loadManagement().then((m) => ({
    default: m.WorkspaceRename,
  })),
);
const WorkspaceSecurity = lazy(() =>
  import("./workspace-management.tsx").then((m) => ({
    default: m.WorkspaceSecurity,
  })),
);
const CreateWorkspace = lazy(() =>
  import("./workspace-onboarding.tsx").then((m) => ({
    default: m.CreateWorkspace,
  })),
);
const JoinWorkspace = lazy(() =>
  import("./workspace-onboarding.tsx").then((m) => ({
    default: m.JoinWorkspace,
  })),
);
const WorkspacePolicyDialog = lazy(() =>
  import("./workspace-policy.tsx").then((module) => ({
    default: module.WorkspacePolicyDialog,
  })),
);
const ConnectorsDialog = lazy(() =>
  import("./connectors.tsx").then((module) => ({
    default: module.ConnectorsDialog,
  })),
);

const WorkspaceDataDialog = lazy(() =>
  import("./workspace-data.tsx").then((module) => ({
    default: module.WorkspaceDataDialog,
  })),
);

const WorkspaceAuditDialog = lazy(() =>
  import("./workspace-audit.tsx").then((module) => ({
    default: module.WorkspaceAuditDialog,
  })),
);

const ServiceAccountsDialog = lazy(() =>
  import("./service-accounts.tsx").then((module) => ({
    default: module.ServiceAccountsDialog,
  })),
);

const Palette = lazy(() =>
  import("./palette.tsx").then((m) => ({ default: m.Palette })),
);
const ActivityDialog = lazy(() =>
  import("./activity.tsx").then((m) => ({ default: m.ActivityDialog })),
);
const loadSearch = () => import("./search-page.tsx");
const SearchPage = lazy(() =>
  loadSearch().then((m) => ({ default: m.SearchPage })),
);
const loadFindingInbox = () => import("./finding-inbox.tsx");
const FindingInbox = lazy(() =>
  loadFindingInbox().then((m) => ({ default: m.FindingInbox })),
);
const Checkbox = lazy(() =>
  import("@cloudflare/kumo/components/checkbox").then((module) => ({
    default: module.Checkbox,
  })),
);
const loadTabs = () => import("@cloudflare/kumo/components/tabs");
const Tabs = lazy(() =>
  loadTabs().then((module) => ({
    default: module.Tabs,
  })),
);
const loadUsage = () => import("./usage.tsx");
const UsagePage = lazy(() =>
  loadUsage().then((module) => ({ default: module.UsagePage })),
);
const loadReviews = () => import("./reviews.tsx");
const Reviews = lazy(() =>
  loadReviews().then((module) => ({ default: module.Reviews })),
);
const loadCheckList = () => import("./check-list.tsx");
const CheckList = lazy(() =>
  loadCheckList().then((module) => ({ default: module.CheckList })),
);
const CheckPage = lazy(() =>
  import("./check-page.tsx").then((module) => ({ default: module.CheckPage })),
);
const FindingReplay = lazy(() =>
  import("./finding-replay.tsx").then((module) => ({
    default: module.FindingReplay,
  })),
);
const FixSettingsDialog = lazy(() =>
  import("./fix-settings.tsx").then((module) => ({
    default: module.FixSettingsDialog,
  })),
);
const loadRepairs = () => import("./repairs.tsx");
const Repairs = lazy(() =>
  loadRepairs().then((module) => ({ default: module.Repairs })),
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
const loadDialogs = () => import("./dialogs.tsx");
const OpenAISettingsDialog = lazy(() =>
  loadDialogs().then((module) => ({
    default: module.OpenAISettingsDialog,
  })),
);
const SwitchModelDialog = lazy(() =>
  import("./dialogs.tsx").then((module) => ({
    default: module.SwitchModelDialog,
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
const loadConnections = () => import("./chat-settings.tsx");
const ConnectionsDialog = lazy(() =>
  loadConnections().then((module) => ({
    default: module.ConnectionsDialog,
  })),
);
const loadInvestigation = () => import("./investigation.tsx");
const InvestigationDialog = lazy(() =>
  loadInvestigation().then((module) => ({
    default: module.InvestigationDialog,
  })),
);
const RunningAppDialog = lazy(() =>
  import("./running-app.tsx").then((module) => ({
    default: module.RunningAppDialog,
  })),
);
const loadEditor = () => import("./editor.tsx");
const EditorDialog = lazy(() =>
  loadEditor().then((module) => ({ default: module.EditorDialog })),
);
const loadAgentAccess = () => import("./agent-connection.tsx");
const AgentConnectionDialog = lazy(() =>
  loadAgentAccess().then((module) => ({
    default: module.AgentConnectionDialog,
  })),
);
const IssueAccess = lazy(() =>
  import("./issue-access.tsx").then((m) => ({ default: m.IssueAccess })),
);
const IssueSettings = lazy(() =>
  import("./issue-settings.tsx").then((m) => ({ default: m.IssueSettings })),
);
const JiraFindingDialog = lazy(() =>
  import("./jira.tsx").then((module) => ({
    default: module.JiraFindingDialog,
  })),
);
const loadLinear = () => import("./linear.tsx");
const LinearFindingAction = lazy(() =>
  loadLinear().then((module) => ({
    default: module.LinearFindingAction,
  })),
);

// The page in the address starts loading its code as soon as this file runs,
// not after the workspace has arrived and React has taken over the page. A
// failed early load is ignored here; showing the page reports it.
const pageCode: Record<string, () => PromiseLike<unknown>> = {
  finding: detailParts,
  agent: detailParts,
  run: detailParts,
  reviews: loadReviews,
  checks: loadCheckList,
  usage: loadUsage,
};
if (typeof window !== "undefined") {
  const { hash, pathname } = window.location;
  // "#runs", "/reviews", or "/workspace/runs".
  const [first, second] = (
    hasPageHash() ? hash.slice(1) : pathname.slice(1)
  ).split(/[/?]/);
  const page = (hasPageHash() || !second ? first : second) ?? "";
  if (Object.hasOwn(pageCode, page))
    void Promise.resolve(pageCode[page]!()).catch(() => undefined);
}

// A section's code starts loading when someone points at or focuses its
// link, so it is usually ready by the click. A failed early load is ignored
// here; opening the section reports it as before.
const sectionCode: Partial<
  Record<(typeof navigationItems)[number]["path"], () => Promise<unknown>>
> = { reviews: loadReviews, findings: loadFindingInbox };
// Findings always opens fresh from the navigation; its filters are kept only
// while a finding is open. See web/finding-view-memory.ts.
const openSection = (path: (typeof navigationItems)[number]["path"]) => {
  if (path !== "findings") return navigate(path);
  forgetFindingView();
  navigate(openFindingsRoute());
};
// The same page as a link. It works before the page's code has started, and
// opens in a new tab.
const sectionHref = (
  path: (typeof navigationItems)[number]["path"],
  slug?: string,
) =>
  slug ? pagePath(slug, path) : path === "reviews" ? "/reviews" : `/#${path}`;
/** Opens a link's page here, unless a new tab or window was asked for. */
const follow = (open: () => void) => (event: MouseEvent) => {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  open();
};
const prefetchSection = (path: (typeof navigationItems)[number]["path"]) => {
  void sectionCode[path]?.().catch(() => undefined);
};
/** The same for a button that opens a page or a dialog. */
const early = (load?: () => Promise<unknown>) => {
  const start = () => void load?.().catch(() => undefined);
  return { onPointerEnter: start, onFocus: start };
};
const settingsCode = (state: State) => () =>
  !state.permissions
    ? loadDialogs()
    : state.permissions.includes("admin")
      ? Promise.all([loadDialogs(), loadManagement()])
      : loadMembers();

type DialogName =
  | "command"
  | "search"
  | "activity"
  | "tokens"
  | "openai"
  | "billing"
  | "integrations"
  | "fixes"
  | "connections";

// The page in the address. The server can't see it and starts on Findings, and
// so does the browser while it takes over the server's page. Until it has read
// the address the frame is "starting", and web/workspace.css hides the page and
// its mark in the navigation if the address names another. When the browser
// builds the dashboard itself, as after signing in, the right page comes first.
function useRoute() {
  const client = useClientReady();
  const [known, setKnown] = useState(client);
  // Runs with the effects that read the address, so they render once together.
  useEffect(() => setKnown(true), []);
  const [route, setRoute] = useState<Route>(() =>
    client ? routeFromLocation(window.location) : { name: "findings" },
  );
  return [route, setRoute, !known] as const;
}

// Finds the navigation link that had the focus in the loading frame, in the
// dashboard that takes the frame's place.
let focusedLink = "";

export function Dashboard({
  resolveAddress,
  selectedOwner,
  selectedSlug,
  projectNumbers,
  accountAction,
  accountEmail,
  signOut,
  signingOut,
  initialState,
  initialError,
}: {
  resolveAddress?: Parameters<typeof followPagePaths>[1];
  selectedOwner?: string;
  selectedSlug?: string;
  projectNumbers?: Record<string, string>;
  accountAction?: ReactElement;
  accountEmail?: string;
  signOut?: () => void;
  signingOut?: RefObject<boolean>;
  initialState?: State;
  initialError?: string;
}) {
  const client = useClientReady();
  const colorScheme = useColorScheme();
  const [state, setState] = useState<State | undefined>(initialState);
  const stateRef = useRef(state);
  stateRef.current = state;
  const [detail, setDetail] = useState<Detail>();
  // Why the current run route has no detail, so the page can say so and retry.
  const [detailError, setDetailError] = useState<DetailLoadError>();
  const detailRef = useRef(detail);
  detailRef.current = detail;
  const [queueFinding, setQueueFinding] = useState<FindingQueueDetail>();
  const [route, setRoute, starting] = useRoute();
  const routeRef = useRef(route);
  routeRef.current = route;
  useLayoutEffect(() => {
    if (focusedLink && document.activeElement === document.body)
      document
        .querySelector<HTMLElement>(focusedLink)
        ?.focus({ preventScroll: true });
    focusedLink = "";
  }, []);
  // Start the detail chunk with the page's data request, not after it.
  useEffect(() => {
    if (["run", "agent", "finding"].includes(route.name)) void detailParts();
    // The fix panel and the Linear action make their own requests, so their
    // code comes with the page too. A failed early load is ignored here;
    // showing the part reports it.
    if (["agent", "finding"].includes(route.name))
      void loadRepairs().catch(() => undefined);
    if (route.name === "finding") void loadLinear().catch(() => undefined);
    // Tests and Fixes are one page with two tabs.
    if (route.name === "checks")
      void loadReviews().then(Reviews.ready, () => undefined);
    if (route.name === "reviews")
      void loadCheckList().then(CheckList.ready, () => undefined);
  }, [route.name]);
  const [restartProvider, setRestartProvider] =
    useState<ReturnType<typeof takeConnectionRestart>>();
  const [notice, setNoticeState] = useState({
    message: initialError || "",
    variant: "error" as "error" | "default",
  });
  const setNotice = useCallback(
    (message: string) => {
      if (signingOut?.current && message === "Sign in to continue.") return;
      setNoticeState({ message, variant: "error" });
    },
    [signingOut],
  );
  const notifiedAt = useRef(0);
  const notify = useCallback((message: string) => {
    notifiedAt.current = performance.now();
    setNoticeState({ message, variant: "default" });
  }, []);
  const [search, setSearch] = useState("");
  const searchInput = useRef<HTMLInputElement>(null);
  const [refreshSlot, setRefreshSlot] = useState<HTMLElement | null>(null);
  const [projectFilter, setProjectFilter] = useState(() =>
    starting ? "" : projectInAddress(),
  );
  const [agentView, setAgentView] = useState<AgentStatus>("active");
  const [agentSort, setAgentSort] = useState<AgentListOrder>("custom");
  // On wide screens the list can stay alongside an agent.
  const [showAgents, setShowAgents] = useState(false);
  const wide = useMediaQuery("(min-width: 1100px)");
  // From here a finding opens beside its list instead of on its own page.
  const roomForFinding = useMediaQuery("(min-width: 1024px)");
  // Counts saved changes to findings, so their count is read again.
  const [findingChanges, setFindingChanges] = useState(0);
  const findingChanged = useCallback(
    () => setFindingChanges((value) => value + 1),
    [],
  );
  // The finding last saved as read: its dot goes, and the count goes down.
  const [readFinding, setReadFinding] = useState<{ id: string }>();
  const findingRead = useCallback((id: string) => setReadFinding({ id }), []);
  const [runFilters, setRunFilters] = useState<RunHistoryFilters>({});
  const [runPage, setRunPage] = useState(1);
  const [runActions, setRunActions] = useState<HTMLDivElement | null>(null);
  const [runTab, setRunTab] = useState("overview");
  const { rememberRoute, origin, returnFindingId, returnDisclosures } =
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
  const [quickStartOpen, setQuickStartOpen] = useState(false);
  // The new investigation form, and the repository it starts with.
  const [investigation, setInvestigation] = useState<{
    initial?: RepositoryChoice;
  }>();
  const [runningAppFor, setRunningAppFor] = useState<string>();
  const [dialog, setDialog] = useState<DialogName>();
  const [keyProvider, setKeyProvider] = useState<ProviderId>("openai");
  useEffect(() => {
    const open = (event: KeyboardEvent) => {
      if (sessionRef.current === "expired") return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        if (document.querySelector('[role="dialog"], [role="alertdialog"]'))
          return;
        event.preventDefault();
        setDialog("search");
      } else if (
        event.key === "/" &&
        stateRef.current?.role !== "billing" &&
        pageKey(event)
      ) {
        event.preventDefault();
        openSearch();
      }
    };
    document.addEventListener("keydown", open);
    return () => document.removeEventListener("keydown", open);
  }, []);
  useEffect(() => {
    // An early search page kept what was searched for. Nothing shows it now.
    try {
      for (const key of Object.keys(localStorage))
        if (key.startsWith("lux-searches:")) localStorage.removeItem(key);
    } catch {
      // Blocked storage holds nothing.
    }
  }, []);
  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.has("billing")) {
      setBillingReturn(url.searchParams.get("billing") || undefined);
      setDialog("billing");
      url.searchParams.delete("billing");
      url.hash = "usage";
      replaceAddress(url);
    }
  }, []);
  const [alertAgentId, setAlertAgentId] = useState<string>();
  const closeConnections = () => {
    setDialog(undefined);
    setRestartProvider(undefined);
    setAlertAgentId(undefined);
    setDeploymentAgentId(undefined);
  };
  const [deploymentAgentId, setDeploymentAgentId] = useState<string>();
  const [fixProjectId, setFixProjectId] = useState<string>();
  const [fixesRevision, setFixesRevision] = useState(0);
  const openProjectFixSettings = (projectId: string) => {
    setFixProjectId(projectId);
    setDialog("fixes");
  };
  const [resumeLinearFindingId, setResumeLinearFindingId] = useState<string>();
  const [preflightAgent, setPreflightAgent] = useState("");
  const [reviewBillingKey, setReviewBillingKey] = useState(false);
  const [modelSwitch, setModelSwitch] = useState<{
    agent: Agent;
    model: ModelId;
  }>();
  const [preflightCredits, setPreflightCredits] = useState({
    offered: false,
    preferred: false,
  });
  const [billingReturn, setBillingReturn] = useState<string>();
  const preflightRef = useRef("");
  const [startPhase, setStartPhase] = useState<RunStartPhase>("checking");
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const loading = useRef<Promise<void> | undefined>(undefined);
  const csrf = useRef<string | undefined>(initialState?.csrf);
  const stateRevision = useRef<string | undefined>(initialState?.revision);
  const initialRead = useRef(Boolean(initialState || initialError));
  const [session, setSession] = useState<"ready" | "expired">(
    initialError === "Sign in to continue." ? "expired" : "ready",
  );
  const sessionRef = useRef(session);
  const runRevision = useRef<{ id: string; value: string } | undefined>(
    undefined,
  );
  // The visit whose run on screen was read for it, not kept from before.
  const freshRun = useRef<Route | undefined>(undefined);
  const queueFindingRef = useRef<FindingQueueDetail | undefined>(undefined);
  const acceptedInvite = useRef("");
  useEffect(() => {
    if (
      state?.role === "billing" &&
      route.name !== "usage" &&
      route.name !== "new-workspace"
    )
      navigate("usage");
  }, [state?.role, route.name]);
  const [inviteToken, setInviteToken] = useState<string | null>(null);
  useEffect(() => {
    setInviteToken(new URL(location.href).searchParams.get("workspaceInvite"));
  }, []);
  const queueFindingUpdatedAt = useRef(0);

  const requestNow = useCallback<RequestFn>(
    async <T,>(
      path: string,
      method = "GET",
      data?: unknown,
      headers?: Record<string, string>,
      signal?: AbortSignal,
    ) => {
      // Ready + 401 -> renew Clerk's token once and retry once. A failed
      // renewal or a second 401 -> expired. Expired requests stay local until
      // sign-in reloads the workspace. Every 401 comes from an access check
      // that runs before the request's work, so the retry cannot repeat a
      // write. Permission and service errors keep ready state.
      const requireSession = () => {
        if (sessionRef.current === "expired")
          throw new Error("Sign in to continue.");
      };
      requireSession();
      const send = () =>
        fetch(path, {
          method,
          signal,
          headers: {
            "Content-Type": "application/json",
            ...(selectedOwner ? { "X-Lux-Workspace": selectedOwner } : {}),
            ...(csrf.current ? { "X-Lux-Csrf": csrf.current } : {}),
            ...headers,
          },
          ...(data === undefined ? {} : { body: JSON.stringify(data) }),
        });
      let response: Response;
      try {
        response = await send();
        if (
          response.status === 401 &&
          !signingOut?.current &&
          (await renewSession()) &&
          !signingOut?.current
        ) {
          requireSession();
          response = await send();
        }
      } catch (error) {
        reportBrowserError(error, "request");
        throw error;
      }
      if (response.status === 401) {
        // Logout may start during either fetch or while Clerk renews.
        if (signingOut?.current) throw new Error("Sign in to continue.");
        sessionRef.current = "expired";
        setSession("expired");
        setDialog(undefined);
        setEditor(undefined);
        setInvestigation(undefined);
        setRunningAppFor(undefined);
        setQuickStartOpen(false);
        setRegressionEditorId(undefined);
        setPreflightAgent("");
        preflightRef.current = "";
        setConfirmation((current) => {
          current?.resolve(false);
          return undefined;
        });
        throw new Error("Sign in to continue.");
      }
      const reference = response.headers.get("X-Lux-Request-Id") || undefined;
      if (
        response.ok &&
        response.headers.get("content-type")?.startsWith("text/csv")
      )
        return (await response.text()) as T;
      let result: T & { error?: string; clear?: string };
      try {
        result = await response.json();
      } catch (error) {
        reportBrowserError(error, "request", { failedRequestId: reference });
        throw new Error(
          `Lux returned an unreadable response.${reference ? ` Reference: ${reference}.` : ""}`,
        );
      }
      requireSession();
      if (!response.ok)
        throw Object.assign(
          new Error(
            `${result.error || "Request failed."}${response.status >= 500 && reference ? ` Reference: ${reference}.` : ""}`,
          ),
          { status: response.status, clear: result.clear },
        );
      return result;
    },
    [selectedOwner, signingOut],
  );
  // Reads started ahead of their page belong to one sign-in and workspace.
  const earlyReads = useMemo(() => new EarlyReads(), [requestNow]);
  const request = useCallback<RequestFn>(
    function request<T>(
      path: string,
      method = "GET",
      data?: unknown,
      headers?: Record<string, string>,
      signal?: AbortSignal,
    ): Promise<T> {
      if (method === "GET" && !headers && !signal) {
        const read = earlyReads.take<T>(path);
        if (read)
          return read.then((value) =>
            value === undefined ? requestNow<T>(path) : value,
          );
      } else if (!readsOnly(method, path)) {
        // A read started while the change is under way can hold what was
        // there before it, so they are forgotten again when it ends.
        const forget = () => {
          earlyReads.clear();
          keptPagesOf(request).clear();
        };
        forget();
        return requestNow<T>(path, method, data, headers, signal).finally(
          forget,
        );
      }
      return requestNow<T>(path, method, data, headers, signal);
    },
    [requestNow, earlyReads],
  );
  const keptPages = keptPagesOf(request);
  const {
    list: workspaces,
    error: workspaceError,
    updateProfile,
  } = useWorkspaceList(request, !!state?.hosted, state?.csrf);
  useEffect(() => {
    if (!resolveAddress) return;
    // Back can arrive before the switcher loads. The server already named
    // the open workspace, so its list and filters can be restored at once.
    if (workspaces) return followPagePaths(workspaces, resolveAddress, request);
    if (selectedOwner && selectedSlug)
      return followPagePaths(
        { current: selectedOwner, slug: selectedSlug },
        resolveAddress,
        request,
      );
  }, [workspaces, resolveAddress, request, selectedOwner, selectedSlug]);

  // What a page reads when it opens, as far as its link can tell.
  const routeReads = useCallback(
    (name: string, id: string) => {
      if (name === "run") return [runPath(id)];
      if (name === "finding")
        return findingReads(id, rememberedFinding(request, id));
      if (name !== "agent") return [];
      // The agent's project is known once the workspace lists the agent.
      const projectId = stateRef.current?.agents.find(
        (item) => item.id === id,
      )?.projectId;
      return [
        `/api/agents/${id}`,
        ...(projectId ? [`/api/projects/${projectId}`] : []),
      ];
    },
    [request],
  );
  const readEarly = useCallback(
    (name: string, id: string) => {
      if (!["run", "finding", "agent"].includes(name)) return;
      for (const path of routeReads(name, id))
        earlyReads.start(path, () => requestNow(path));
      // The page's code starts with its reads. Showing a part reports a
      // failed load.
      void Promise.resolve(detailParts()).catch(() => undefined);
      if (name !== "finding") void loadTabs().catch(() => undefined);
      if (name !== "run") void loadRepairs().catch(() => undefined);
      if (name === "finding") void loadLinear().catch(() => undefined);
    },
    [routeReads, earlyReads, requestNow],
  );
  const readEarlyRef = useRef(readEarly);
  readEarlyRef.current = readEarly;
  // Resting the pointer on a link to a run, a finding or an agent, moving
  // keyboard focus to one, or pressing it starts that page's reads and code, so
  // it opens without waiting. A read is used once, within 10 seconds; the open
  // page then checks for newer changes as usual.
  useEffect(() => {
    let timer: number | undefined;
    const target = (event: Event) => {
      const [, name, id] =
        (event.target instanceof Element
          ? event.target
              .closest(
                'a[href^="#run/"], a[href^="#finding/"], a[href^="#agent/"]',
              )
              ?.getAttribute("href")
              ?.match(/^#(run|finding|agent)\/([\w-]+)$/)
          : undefined) ?? [];
      // A click can focus the link and use its reads before this fires.
      const current = routeRef.current;
      return name &&
        id &&
        !(current.name === name && "id" in current && current.id === id)
        ? ([name, id] as const)
        : undefined;
    };
    const rest = (event: Event) => {
      window.clearTimeout(timer);
      const link = target(event);
      if (!link) return;
      timer = window.setTimeout(() => {
        const current = routeRef.current;
        if (
          current.name === link[0] &&
          "id" in current &&
          current.id === link[1]
        )
          return;
        readEarly(...link);
      }, 100);
    };
    // A mouse button goes down some time before the click it becomes. A
    // finger goes down to scroll as well, so it waits for the click.
    const press = (event: PointerEvent) => {
      if (event.pointerType !== "mouse" || event.button !== 0) return;
      const link = target(event);
      if (link) readEarly(...link);
    };
    document.addEventListener("pointerover", rest);
    document.addEventListener("focusin", rest);
    document.addEventListener("pointerdown", press);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("pointerover", rest);
      document.removeEventListener("focusin", rest);
      document.removeEventListener("pointerdown", press);
    };
  }, [readEarly]);

  const refresh = useCallback(
    (
      forceQueueFinding = false,
      stateOnly = false,
      ifChanged = false,
      routeOnly = false,
    ) => {
      // Queued -> workspace read (with the run, agent or finding page's
      // reads) -> current route read -> settled.
      // Navigation skips obsolete route reads; workspace updates still publish.
      // Writes need a fresh read after an older poll has completed.
      const next = (loading.current || Promise.resolve()).then(async () => {
        const keep = keptPages.reading();
        // A run's, agent's or finding's reads do not depend on the workspace,
        // so they start with the workspace read. Navigation still discards
        // their results below. The agent's project comes from the loaded workspace;
        // an agent the workspace does not list yet reads its project after.
        const readsRoute = !stateOnly && routeRef.current === route;
        // A read started from the run's or finding's link is used here.
        const runRead =
          readsRoute && route.name === "run"
            ? request<Detail>(runPath(route.id))
            : undefined;
        const agentRead =
          readsRoute && route.name === "agent"
            ? request<Agent>(`/api/agents/${route.id}`)
            : undefined;
        const knownProjectId =
          agentRead && route.name === "agent"
            ? stateRef.current?.agents.find((item) => item.id === route.id)
                ?.projectId
            : undefined;
        const projectRead = knownProjectId
          ? request<State["projects"][number]>(
              `/api/projects/${knownProjectId}`,
            )
          : undefined;
        // A finding is read again when it is new, stale or forced.
        const findingRead =
          readsRoute &&
          route.name === "finding" &&
          (forceQueueFinding ||
            !queueFindingRef.current ||
            queueFindingRef.current.finding.id !== route.id ||
            Date.now() - queueFindingUpdatedAt.current >= 30000)
            ? request<FindingQueueDetail>(findingPath(route.id))
            : undefined;
        // A failed workspace read reports first; these reads are not lost.
        for (const read of [runRead, agentRead, projectRead, findingRead])
          read?.catch(() => undefined);
        try {
          const revision = ifChanged ? stateRevision.current : undefined;
          const next = routeOnly
            ? undefined
            : await request<State | { revision: string; unchanged: true }>(
                revision === undefined
                  ? "/api/state"
                  : `/api/state?revision=${encodeURIComponent(revision)}`,
              );
          const changed = next && "unchanged" in next ? undefined : next;
          if (changed) {
            stateRevision.current = changed.revision;
            csrf.current = changed.csrf;
          }
          // The agent page reads its full agent even when the workspace is
          // unchanged, because navigation reuses the workspace revision.
          let routeAgent:
            | { agent: Agent; project: State["projects"][number] }
            | undefined;
          if (agentRead && routeRef.current === route) {
            const agent = await agentRead;
            if (routeRef.current === route) {
              const project = await (agent.projectId === knownProjectId &&
              projectRead
                ? projectRead
                : request<State["projects"][number]>(
                    `/api/projects/${agent.projectId}`,
                  ));
              if (routeRef.current === route) routeAgent = { agent, project };
            }
          }
          if (changed || routeAgent)
            // oxlint-disable-next-line promise/no-callback-in-promise -- This updates React state after the serialized request.
            setState((current) => {
              const base = changed ?? current;
              if (!base || !routeAgent) return base;
              const { agent, project } = routeAgent;
              return {
                ...base,
                agents: [
                  ...base.agents.filter((item) => item.id !== agent.id),
                  agent,
                ],
                projects: [
                  ...base.projects.filter((item) => item.id !== project.id),
                  project,
                ],
              };
            });
          if (stateOnly || routeRef.current !== route) return;
          if (route.name === "finding") {
            setDetail(undefined);
            if (findingRead) {
              let value: FindingQueueDetail;
              try {
                value = await findingRead;
              } catch (cause) {
                // Like a run: a loaded finding stays with a notice, and a
                // first load that fails shows the reason on the page.
                if (
                  routeRef.current !== route ||
                  queueFindingRef.current?.finding.id === route.id
                )
                  throw cause;
                setDetailError(detailLoadError(route.id, cause));
                return;
              }
              if (routeRef.current !== route) return;
              setDetailError(undefined);
              keep(findingPath(route.id), value);
              queueFindingRef.current = value;
              setQueueFinding(value);
              queueFindingUpdatedAt.current = Date.now();
            }
          } else {
            queueFindingRef.current = undefined;
            setQueueFinding(undefined);
            queueFindingUpdatedAt.current = 0;
            if (route.name === "run") {
              try {
                const nextDetail = await (runRead ??
                  request<Detail>(`/api/runs/${route.id}`));
                if (routeRef.current !== route) return;
                // Without a revision the next poll reads the detail again.
                runRevision.current = {
                  id: route.id,
                  value: nextDetail.revision || "",
                };
                setDetailError(undefined);
                keep(runPath(route.id), nextDetail);
                freshRun.current = route;
                setDetail(nextDetail);
              } catch (cause) {
                // A loaded run stays on screen with a notice. A first load that
                // fails replaces the skeleton with the reason and a retry.
                if (
                  routeRef.current !== route ||
                  detailRef.current?.run.id === route.id
                )
                  throw cause;
                setDetailError(detailLoadError(route.id, cause));
              }
            } else {
              runRevision.current = undefined;
              setDetail(undefined);
              setDetailError(undefined);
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
    [request, route, keptPages],
  );
  // A run or finding shows as soon as it is known: at once when it was open
  // before, and otherwise when its own read answers. The read of the
  // workspace, and of the page before, can take longer. refresh() still reads
  // it, which replaces a kept copy with the current one.
  const showEarly = useCallback(() => {
    const keep = keptPages.reading();
    if (route.name === "finding") {
      const path = findingPath(route.id);
      const show = (value: FindingQueueDetail | undefined, readAt: number) => {
        if (
          !value ||
          routeRef.current !== route ||
          // refresh() has already shown what it read.
          (queueFindingRef.current?.finding.id === route.id &&
            queueFindingUpdatedAt.current)
        )
          return;
        if (readAt) keep(path, value);
        setDetailError(undefined);
        queueFindingRef.current = value;
        setQueueFinding(value);
        queueFindingUpdatedAt.current = readAt;
      };
      if (queueFindingRef.current?.finding.id !== route.id)
        show(keptPages.get(path), 0);
      void earlyReads
        .peek<FindingQueueDetail>(path)
        ?.then((value) => show(value, Date.now()));
    }
    if (route.name === "run") {
      const path = runPath(route.id);
      const show = (value: Detail | undefined, fresh: boolean) => {
        // Once this visit has shown a run it read, nothing older replaces it.
        if (!value || routeRef.current !== route || freshRun.current === route)
          return;
        if (fresh) {
          keep(path, value);
          freshRun.current = route;
        }
        // A kept copy has no revision to trust, so the next poll reads the
        // run again even when refresh() could not.
        runRevision.current = {
          id: route.id,
          value: fresh ? value.revision || "" : "",
        };
        setDetailError(undefined);
        setDetail(value);
      };
      if (detailRef.current?.run.id !== route.id)
        show(keptPages.get(path), false);
      void earlyReads.peek<Detail>(path)?.then((value) => show(value, true));
    }
  }, [route, earlyReads, keptPages]);

  const [queueJoin, setQueueJoin] = useState<"pending" | "retry">();
  // Search and Reviews replace the address while a join is in progress.
  const retryInvite = useRef("");
  const inCompany = !!state?.permissions;
  const joinQueue = useCallback(() => {
    const token =
      retryInvite.current ||
      new URLSearchParams(window.location.search).get("findingInvite");
    if (!token || !state?.csrf || acceptedInvite.current === token) return;
    acceptedInvite.current = token;
    retryInvite.current = token;
    const removeInvite = () => {
      const here = new URL(window.location.href);
      if (here.searchParams.get("findingInvite") === token) {
        here.searchParams.delete("findingInvite");
        replaceAddress(here);
        window.dispatchEvent(new Event("lux:address"));
      }
    };
    setQueueJoin("pending");
    void request<{ joined: boolean; workspaceOwner: string }>(
      "/api/findings/team/invites/accept",
      "POST",
      { token },
    )
      .then((result) => {
        localStorage.setItem("lux-finding-workspace", result.workspaceOwner);
        // The address names the queue, so their own list, which may be on screen
        // by now, gives way to it. Someone who opened another page stays there.
        const waiting = routeFromLocation(window.location).name === "findings";
        if (waiting) {
          const hash =
            `#${openFindingsRoute(undefined, undefined, result.workspaceOwner)}` as const;
          // A queue shared with the person opens in their personal workspace.
          if (inCompany) {
            try {
              sessionStorage.setItem("lux-joined-queue", hash);
            } catch {
              // The queue still opens if the confirmation cannot be saved.
            }
            return selectWorkspace("", true, hash);
          }
          replaceAddress(window.location.pathname + hash);
          window.dispatchEvent(new HashChangeEvent("hashchange"));
        } else removeInvite();
        window.dispatchEvent(new Event("lux:finding-workspace"));
        retryInvite.current = "";
        setQueueJoin(undefined);
        notify("You joined the finding queue.");
      })
      .catch((cause) => {
        acceptedInvite.current = "";
        const status = cause?.status;
        if (!status || status === 408 || status === 429 || status >= 500) {
          setQueueJoin("retry");
          return;
        }
        retryInvite.current = "";
        setQueueJoin(undefined);
        // A finished invitation must not be sent again on reload. Keep a
        // page chosen while the request was in flight.
        removeInvite();
        setNotice(
          cause instanceof Error
            ? cause.message
            : "Could not accept invitation.",
        );
      });
  }, [request, state?.csrf, inCompany, notify, setNotice]);
  useEffect(joinQueue, [joinQueue]);
  useEffect(() => {
    if (!state?.csrf) return;
    try {
      const joined = sessionStorage.getItem("lux-joined-queue");
      if (!joined) return;
      sessionStorage.removeItem("lux-joined-queue");
      if (joined === dashboardHash() && !inCompany)
        notify("You joined the finding queue.");
    } catch {
      // Session storage is unavailable.
    }
  }, [state?.csrf, inCompany, notify]);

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
      replaceAddress(window.location.pathname + window.location.hash);
    }
    const callback = new URL(window.location.href);
    const callbackParams = callback.searchParams;
    const restart = takeConnectionRestart(callbackParams);
    if (restart) setRestartProvider(restart);
    if (callbackParams.get("linear") === "cancelled")
      setNotice("Linear connection cancelled.");
    if (callbackParams.get("linear") === "failed")
      setNotice("Couldn’t connect to Linear.");
    if (callbackParams.get("linear") === "connected") {
      const findingId = callbackParams.get("findingId");
      if (findingId) setResumeLinearFindingId(findingId);
      else setDialog("integrations");
      notify("Linear connected.");
    }
    if (callbackParams.get("github") === "connected") {
      const agentId = callbackParams.get("agentId");
      if (agentId) setDeploymentAgentId(agentId);
      setDialog("integrations");
      notify("GitHub connected. Review the deployment rule.");
    }
    if (callbackParams.get("github") === "repositories") {
      setInvestigation({});
    }
    if (["cancelled", "failed"].includes(callbackParams.get("github") ?? "")) {
      setNotice(
        callbackParams.get("github") === "cancelled"
          ? "GitHub is not connected, because the request was cancelled."
          : "Could not connect GitHub. Try again.",
      );
    }
    clearConnectionResult(callbackParams);
    if (callback.href !== window.location.href) replaceAddress(callback);
    // The path the current route was read from. Back from /reviews to /#runs
    // changes the path but not through a hash change, so popstate syncs it.
    let syncedPath = window.location.pathname;
    const currentPage = () => dashboardAddress().split("?")[0];
    let syncedPage = currentPage();
    const syncRoute = () => {
      if (
        window.location.hash &&
        (window.location.pathname.startsWith("/reviews") ||
          (isSearchPath(window.location.pathname) &&
            !/^#search(\?|$)/.test(window.location.hash)))
      )
        replaceAddress("/" + window.location.search + window.location.hash);
      syncedPath = window.location.pathname;
      // A success message belongs to the page it appeared on. Some actions show
      // one and then open the page it is about, so a new message stays.
      if (
        syncedPage !== currentPage() &&
        performance.now() - notifiedAt.current > 1000
      )
        setNoticeState((previous) =>
          previous.message && previous.variant === "default"
            ? { message: "", variant: "default" }
            : previous,
        );
      // A window belongs to the page it was opened on.
      if (syncedPage !== currentPage()) {
        setInvestigation(undefined);
        if (syncedPage !== "#agents/create" || currentPage() !== "#agents")
          setQuickStartOpen(false);
        setRestartProvider(undefined);
      }
      syncedPage = currentPage();
      const next = routeFromLocation(window.location);
      // The page's reads start with the address, not after the reads of the
      // page before it.
      const last = routeRef.current;
      if (
        "id" in next &&
        !(last.name === next.name && "id" in last && last.id === next.id)
      )
        readEarlyRef.current(next.name, next.id);
      const saved = rememberRoute(next);
      if (!["findings", "finding", "logs"].includes(next.name))
        forgetFindingView();
      setRoute((previous) =>
        JSON.stringify(previous) === JSON.stringify(next) ? previous : next,
      );
      if (next.name !== "agent" && next.name !== "agents") setRunPage(1);
      setRunTab(saved?.tab || "overview");
    };
    if (!window.location.hash && window.location.pathname === "/") {
      // The first list belongs to the entry that sign-in opened. Otherwise
      // Forward stops on a blank address before reaching the chosen filters.
      replaceAddress("#findings");
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    }
    // A change of hash alone also fires hashchange, which syncs it.
    const syncPathRoute = () => {
      if (!window.location.hash || window.location.pathname !== syncedPath)
        syncRoute();
    };
    syncRoute();
    // The list reads it too, but the sidebar marks the project from the start.
    if (projectInAddress()) setProjectFilter(projectInAddress());
    window.addEventListener("hashchange", syncRoute);
    window.addEventListener("popstate", syncPathRoute);
    return () => {
      window.removeEventListener("hashchange", syncRoute);
      window.removeEventListener("popstate", syncPathRoute);
    };
  }, []);

  useEffect(() => {
    // The page in the address is not known yet.
    if (starting) return;
    showEarly();
    if (initialRead.current) {
      initialRead.current = false;
      const { name } = routeRef.current;
      if (name === "findings") return;
      // The workspace came with the page. Only these pages read more.
      if (stateRef.current) {
        if (["run", "agent", "finding"].includes(name))
          void refresh(false, false, false, true);
        return;
      }
    }
    // Navigation only needs the workspace when it changed.
    void refresh(false, false, true);
  }, [refresh, starting, showEarly]);

  useEffect(() => {
    const poll = () => {
      // Someone may be watching a running test without touching the page.
      const running = stateRef.current?.runs.some(
        (run) => !terminalRun(run.state),
      );
      if (
        document.visibilityState === "visible" &&
        (pageAttended() || running) &&
        !loading.current
      )
        void refresh(
          false,
          // Keep retrying a run that has not loaded, or shows a kept copy.
          route.name !== "finding" &&
            !(
              route.name === "run" &&
              (detailRef.current?.run.id !== route.id ||
                freshRun.current !== routeRef.current)
            ),
          true,
        );
    };
    const interval = window.setInterval(poll, 30000);
    const stopReturn = onPageReturn(() => {
      if (!loading.current)
        void refresh(false, !["finding", "run"].includes(route.name), true);
    });
    return () => {
      window.clearInterval(interval);
      stopReturn();
    };
  }, [refresh, route.name]);

  useEffect(() => {
    if (route.name !== "run" || detail?.run.id !== route.id) return;
    const settled =
      terminalRun(detail.run.state) &&
      !detail.resources.some((resource) => resource.state !== "complete") &&
      (!detail.worker || detail.worker.state === "retired");
    if (settled && !detail.evidence.length) return;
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
      const keep = keptPages.reading();
      try {
        const version = await request<{ revision: string; state: string }>(
          `/api/runs/${route.id}/revision`,
        );
        if (cancelled || runRevision.current?.id !== route.id) return;
        if (version.revision !== runRevision.current.value) {
          // Ask only for records newer than the page holds; read the whole
          // run again when the merged copy no longer matches it.
          const held = detailRef.current;
          const after =
            held?.run.id === route.id ? newestRunRecord(held) : undefined;
          const updated =
            (after &&
              held &&
              (await mergeRunDetail(
                held,
                await request<Detail>(
                  `/api/runs/${route.id}?after=${encodeURIComponent(after)}`,
                ),
              ))) ||
            (await request<Detail>(`/api/runs/${route.id}`));
          if (cancelled) return;
          runRevision.current = {
            id: route.id,
            value: updated.revision || version.revision,
          };
          keep(runPath(route.id), updated);
          freshRun.current = routeRef.current;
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
      // A settled run changes only when its saved evidence expires, after a
      // day or more, so check it rarely.
      settled ? 300000 : terminalRun(detail.run.state) ? 15000 : 5000,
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

  const bootSlow = useSlow(!state && !notice.message && session !== "expired");
  const confirmChoice = useCallback(
    (
      title: string,
      description: string,
      action = "Continue",
      destructive = false,
      details?: ReactNode | Promise<ReactNode>,
    ) =>
      new Promise<boolean>((resolve) => {
        const choice = { title, description, action, destructive, resolve };
        if (!(details instanceof Promise)) {
          setConfirmation({ ...choice, details });
          return;
        }
        setConfirmation({ ...choice, pending: true });
        void details.then((content) => {
          setConfirmation((current) =>
            current?.resolve === resolve
              ? { ...choice, details: content }
              : current,
          );
        });
      }),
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
  const editProject = (id: string) => {
    // Load the editor alongside the full project fetched by ProjectDetail.
    void loadEditor().catch(() => undefined);
    openDetail("general", "edit:" + id);
  };
  // A link can open the form for someone who may only look.
  const refused = !!investigation && !!state && !allowed(state, "write");
  useEffect(() => {
    if (!refused) return;
    setInvestigation(undefined);
    setNotice("Ask an admin or an operator to start an investigation.");
  }, [refused, setNotice]);
  const openProviderKeys: OpenProviderKeys = (provider) => {
    if (state && !allowed(state, "credentials"))
      return setNotice(
        `Ask an admin to add a key for ${PROVIDERS[provider]}, then run this agent.`,
      );
    setKeyProvider(provider);
    setDialog("openai");
  };
  const openEditor = (next: EditorState) => {
    const saved = state?.agents.find((agent) => agent.id === next.id);
    // A regression test has its own form.
    if (!saved?.regression && !saved?.nativeRegression)
      void loadEditor().catch(() => undefined);
    void openEditorWithSettings(next);
  };
  const newInvestigation = (initial?: RepositoryChoice) =>
    setInvestigation({ initial });
  const openEditorWithSettings = async (next: EditorState) => {
    if (state?.bounded && next.id) {
      try {
        const readProject = (projectId: string) =>
          request<State["projects"][number]>(`/api/projects/${projectId}`);
        // The list names the agent's project, so both start together.
        const knownProjectId = state.agents.find(
          (item) => item.id === next.id,
        )?.projectId;
        const projectRead = knownProjectId
          ? readProject(knownProjectId)
          : undefined;
        // A failed agent read reports first.
        projectRead?.catch(() => undefined);
        const agent = await request<Agent>(`/api/agents/${next.id}`);
        const project = await (projectRead && agent.projectId === knownProjectId
          ? projectRead
          : readProject(agent.projectId));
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
    if (
      state.permissions &&
      !state.permissions.includes(
        next.type === "credential" ? "credentials" : "write",
      )
    )
      return setNotice("Your workspace role does not permit this action.");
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
  // An agent that was just saved is not in this render's workspace yet.
  const startSaved = (agent: Agent, review = false) =>
    start(agent.id, review, agent);
  const start = (agentId: string, review = false, saved?: Agent) => {
    const agent = saved ?? state?.agents.find((a) => a.id === agentId);
    const provider = modelProvider(agent?.model);
    // Lux credits pay for hosted runs on Claude models.
    const credits = !!state && creditsOffered(state, agent);
    const missingKey = !!state && keyMissing(state, agent);
    const claude =
      missingKey && !credits && state && agent && allowed(state, "write")
        ? creditsModel(state, agent)
        : undefined;
    if (claude && agent) {
      setModelSwitch({ agent, model: claude });
    } else if (missingKey && !credits) {
      openProviderKeys(provider);
    } else if (!preflightRef.current) {
      preflightRef.current = agentId;
      setNotice("");
      setStartPhase("checking");
      setReviewBillingKey(review);
      setPreflightCredits({ offered: credits, preferred: !!missingKey });
      setPreflightAgent(agentId);
    }
  };

  // How many open findings this person has not read, beside Findings in the
  // sidebar and where a finding would open. A role that cannot save what it
  // reads has no unread findings.
  const [unreadFindings, setUnreadFindings] = useState<number>();
  const marksRead =
    !!state &&
    state.role !== "billing" &&
    (!state.permissions || state.permissions.includes("write"));
  const workspaceRevision = state?.revision;
  useEffect(() => {
    if (!marksRead) return;
    let live = true;
    void request<{ total: number }>("/api/findings/search", "POST", {
      feedStatus: "needs_review",
      snooze: "active",
      unreadOnly: true,
      page: 1,
      pageSize: 1,
    })
      .then((queue) => {
        if (live) setUnreadFindings(queue.total);
      })
      .catch(() => {
        if (live) setUnreadFindings((known) => known ?? 0);
      });
    return () => {
      live = false;
    };
  }, [request, marksRead, workspaceRevision, findingChanges, readFinding]);

  // The tab names the page, or the finding, run or agent on it.
  const tab =
    route.name === "new-workspace"
      ? "New workspace"
      : route.name === "finding" && queueFinding?.finding.id === route.id
        ? queueFinding.finding.title
        : ((state && pageCopy(route, state, detail).title) ??
          STATIC_TITLES[route.name]);
  useEffect(() => {
    document.title = tab ? `${tab} · Lux` : "Lux";
  }, [tab]);

  const section = sectionFor(route);
  const lastPage = useRef<{
    href: string;
    label: string;
    index?: number;
    owner?: string;
  }>(undefined);
  const owner = selectedOwner ?? workspaces?.current;
  useLayoutEffect(() => {
    if (section === "workspace" || starting) return;
    lastPage.current = {
      href: location.href,
      label:
        navigationItems.find((item) => item.path === section)?.label ||
        tab ||
        "Findings",
      index: window.navigation?.currentEntry?.index,
      owner,
    };
    if (route.name !== "findings") return;
    // Filters replace this entry. A project can get its readable path
    // after navigation, even when the selected page stays the same.
    const remember = () => {
      if (!lastPage.current || dashboardHash().split("?")[0] !== "#findings")
        return;
      lastPage.current.href = location.href;
      lastPage.current.index = window.navigation?.currentEntry?.index;
    };
    window.addEventListener("lux:address", remember);
    window.addEventListener("lux:path", remember);
    return () => {
      window.removeEventListener("lux:address", remember);
      window.removeEventListener("lux:path", remember);
    };
  }, [section, starting, route, tab, owner]);
  const personalMenu = workspaces?.actor ? (
    <PersonalMenu
      key={workspaces.actor}
      email={accountEmail}
      profile={workspaces.profile}
      save={updateProfile}
      request={request}
      signOut={signOut}
    />
  ) : null;

  const backLink = backLinkFor(route);
  const frame = (
    actions: SettingsAction[],
    main: ReactNode,
    overlays?: ReactNode,
  ) => (
    <WorkspaceFrame
      slug={
        selectedSlug ??
        (resolveAddress
          ? workspaces?.workspaces.find(
              (item) => item.owner === workspaces.current,
            )?.slug
          : undefined)
      }
      starting={starting}
      csrf={state?.csrf}
      session={session}
      section={section}
      actions={actions}
      personalMenu={personalMenu}
      accountAction={accountAction}
      projects={
        state && state.role !== "billing"
          ? {
              items: state.projects,
              selected: section === "findings" ? projectFilter : "",
              href: (id) => {
                const key = projectNumbers?.[id];
                return selectedSlug && key
                  ? pagePath(selectedSlug, "project", undefined, {
                      kind: "project",
                      key,
                    })
                  : projectHref(id, selectedOwner ?? workspaces?.current);
              },
              open: (id) =>
                navigate(
                  openFindingsRoute({
                    id,
                    owner: selectedOwner ?? workspaces?.current,
                  }),
                ),
              add:
                !state.permissions || state.permissions.includes("write")
                  ? () => newInvestigation()
                  : undefined,
            }
          : undefined
      }
      counts={{
        findings: unreadFindings ?? 0,
        runs: state ? waitingRuns(state).length : 0,
      }}
      switcher={
        <WorkspaceMenu
          operator={state?.operator}
          list={workspaces}
          error={workspaceError}
          accountEmail={accountEmail}
          settings={
            !state
              ? undefined
              : state.role === "billing"
                ? {
                    label: "Usage and billing",
                    early: early(loadUsage),
                    open: () => navigate("usage"),
                  }
                : {
                    label: "Workspace settings",
                    early: early(settingsCode(state)),
                    open: () => navigate(workspaceSettingsRoute(state)),
                  }
          }
          theme={savedColorScheme}
          setTheme={setColorScheme}
          changePassword={
            state?.identity === "local" && !state.operator
              ? () => window.location.assign("/account/password")
              : undefined
          }
          signOut={signOut}
        />
      }
      search={state && state.role !== "billing" ? openSearch : undefined}
      newRun={
        state && state.role !== "billing" ? (
          <NewRunMenu
            agents={
              !state.permissions || state.permissions.includes("run")
                ? state.agents.filter((agent) => !agent.archivedAt)
                : []
            }
            start={start}
            create={
              !state.permissions || state.permissions.includes("write")
                ? () => newInvestigation()
                : undefined
            }
          />
        ) : undefined
      }
    >
      {main}
      {overlays}
    </WorkspaceFrame>
  );

  if (inviteToken && state && session === "expired")
    return (
      <main className="onboarding-body">
        <SessionNotice />
      </main>
    );
  if (inviteToken && state)
    return (
      <DeferredContent placeholder={<OnboardingPlaceholder />}>
        <JoinWorkspace
          request={request}
          token={inviteToken}
          accountEmail={accountEmail}
          signOut={signOut}
        />
      </DeferredContent>
    );
  if (route.name === "new-workspace" && state?.hosted)
    return (
      <DeferredContent placeholder={<OnboardingPlaceholder />}>
        <CreateWorkspace request={request} step={route.step} />
      </DeferredContent>
    );

  // Before the workspace loads, show the frame and the route's own title.
  if (!state)
    return frame(
      [],
      <BootPage
        route={route}
        backLink={backLink}
        loading={session !== "expired" && !notice.message}
      >
        {session === "expired" ? (
          <SessionNotice />
        ) : notice.message ? (
          <div className="load-failure">
            <Banner title={notice.message} variant="error" />
            <Button
              data-startup-reload={client ? undefined : ""}
              onClick={(event) => {
                event.preventDefault();
                setNotice("");
                void refresh();
              }}
            >
              Try again
            </Button>
            {notice.message.includes("SSO") ? accountAction : null}
            <OpenPersonalWorkspace />
          </div>
        ) : (
          <WorkspaceBoot
            route={route}
            slow={bootSlow}
            retry={() => window.location.reload()}
          />
        )}
      </BootPage>,
    );

  const page =
    route.name === "finding" && queueFinding
      ? { title: queueFinding.finding.title }
      : pageCopy(route, state, detail);
  // A run or finding that failed to load keeps a plain heading above its error.
  const title =
    page.title ??
    (route.name === "run" && detailError?.id === route.id
      ? "Run"
      : route.name === "finding" && detailError?.id === route.id
        ? "Finding"
        : undefined);
  const openedFinding =
    route.name === "finding" && queueFinding?.finding.id === route.id
      ? queueFinding.finding
      : undefined;
  const can = (permission: string) => allowed(state, permission);
  const settings = workspaceSettingsActions(state, setDialog, openEditor, () =>
    newInvestigation(),
  );
  settings.push(
    ...(can("read") && state.role !== "billing"
      ? [
          {
            label: "Last 30 days",
            icon: <ActivityIcon />,
            separator: true,
            select: () => navigate("workspace/activity"),
          },
        ]
      : []),
    {
      label: colorScheme === "dark" ? "Use light mode" : "Use dark mode",
      theme: true,
      select: () => setColorScheme(colorScheme === "dark" ? "light" : "dark"),
    },
    {
      label: "Use system theme",
      theme: true,
      select: () => setColorScheme("system"),
    },
  );
  const split = wide && showAgents && route.name === "agent";
  // Until a workspace has a finding, its setup has the page to itself. The list
  // waits for the address, which may name another page: loading it for nothing
  // holds that page back.
  const findingSplit =
    !starting &&
    roomForFinding &&
    (route.name === "finding" ||
      (route.name === "findings" && state.findings.length > 0));
  const currentWorkspace = workspaces?.workspaces.find(
    (workspace) => workspace.owner === workspaces.current,
  );
  const providerKeyDialog =
    dialog === "openai" ? (
      <DeferredContent
        title="AI provider keys"
        close={() => setDialog(undefined)}
      >
        <OpenAISettingsDialog
          initialProvider={keyProvider}
          model={state.model}
          request={request}
          close={() => setDialog(undefined)}
          refresh={refresh}
        />
      </DeferredContent>
    ) : null;
  const service = restartProvider === "linear" ? "Linear" : "GitHub";
  const returnTo =
    restartProvider === "repositories"
      ? "repositories-agents"
      : route.name === "findings"
        ? "repositories"
        : route.name === "reviews" || route.name === "checks"
          ? route.name
          : undefined;
  const restartDialog =
    route.name === "agents" &&
    !route.create &&
    (restartProvider === "github" || restartProvider === "linear") &&
    (restartProvider === "linear" || state.hosted) &&
    can("credentials") &&
    session === "ready"
      ? restartProvider
      : undefined;
  const dismissRestart = () => {
    if (restartDialog) setDialog("integrations");
    setRestartProvider(undefined);
  };
  const findingUnavailable =
    route.name === "finding" &&
    detailError?.id === route.id &&
    queueFinding?.finding.id !== route.id;
  const connectionStart = (
    source: NonNullable<typeof restartProvider>,
    projectId?: string,
  ) => {
    const params = new URLSearchParams();
    if (
      source === "fixes" &&
      (route.name === "agent" || route.name === "finding")
    ) {
      params.set("restartFrom", route.name);
      params.set("restartId", route.id);
    } else if (
      (source === "fixes" || source === "github") &&
      route.name === "workspace" &&
      route.section === "automatic-fixes"
    ) {
      const project = projectId ?? route.detail?.split(":")[0];
      if (project) params.set("returnTo", "fixes-" + project);
    } else if (source === "github" && route.name === "agent") {
      params.set("agentId", route.id);
    } else if (source === "linear" && route.name === "finding") {
      params.set("findingId", route.id);
    } else if (
      route.name === "agents" &&
      route.create &&
      (source === "investigation" || source === "github")
    ) {
      params.set("returnTo", "create-agent");
      params.set("restartFrom", "agents");
    } else if (source === "investigation") {
      params.set("returnTo", "repositories");
      if (route.name === "agents") params.set("restartFrom", "agents");
    } else if (source !== "linear" && returnTo)
      params.set("returnTo", returnTo);
    const path =
      source === "linear"
        ? "/api/integrations/linear/start"
        : "/api/integrations/github/start";
    return workspaceApi(params.size ? path + "?" + params : path);
  };
  const restartNotice =
    restartProvider && session === "ready" ? (
      <div
        className={
          findingUnavailable ? "read-error load-failure" : "read-error"
        }
        data-connection-restart
      >
        <div className="repository-picker-heading settings-heading-row">
          {can("credentials") ? (
            <p className="form-error read-error-message" role="alert">
              Couldn’t connect to {service}.
            </p>
          ) : (
            <span role="status" className="muted">
              Ask a workspace administrator to connect {service}.
            </span>
          )}
          <ControlTooltip label="Close notice" portal>
            <CloseButton aria-label="Close notice" onClick={dismissRestart} />
          </ControlTooltip>
        </div>
        {can("credentials") ? (
          <RetryButton
            pending={false}
            retry={() => {
              setRestartProvider(undefined);
              leaveFor(connectionStart(restartProvider));
            }}
          />
        ) : null}
      </div>
    ) : null;
  const connectionsDialog =
    dialog === "integrations" || restartDialog ? (
      <DeferredContent title="Connections" close={closeConnections}>
        <ConnectionsDialog
          restart={restartDialog}
          notice={restartDialog ? restartNotice : null}
          dismissNotice={dismissRestart}
          request={request}
          canManageEmail={allowed(state, "admin")}
          agents={state?.agents || []}
          projects={state?.projects || []}
          hosted={!!state?.hosted}
          close={closeConnections}
          notify={notify}
          agentId={alertAgentId}
          deploymentAgentId={deploymentAgentId}
        />
      </DeferredContent>
    ) : null;
  const viewProps: Parameters<typeof WorkspaceView>[0] = {
    restartNotice,
    route,
    reviewer:
      workspaces?.profile ||
      (accountEmail ? { name: accountEmail } : undefined),
    workspaceOwner: selectedOwner ?? workspaces?.current,
    runActions,
    returnFindingId,
    returnDisclosures,
    state,
    detail,
    detailError,
    accountEmail,
    signOut,
    queueFinding,
    search,
    setSearch,
    clearSearch: () => {
      setSearch("");
      setProjectFilter("");
      setRunPage(1);
      searchInput.current?.focus();
    },
    projectFilter,
    setProjectFilter,
    agentView,
    agentSort,
    runFilters,
    runPage,
    setRunPage,
    runTab,
    setRunTab,
    request,
    act,
    refresh,
    companyName:
      currentWorkspace && !currentWorkspace.personal
        ? currentWorkspace.name
        : undefined,
    findingChanged,
    findingRead,
    refreshSlot,
    openEditor,
    newInvestigation,
    openRunningApp: setRunningAppFor,
    buyCredits: () => setDialog("billing"),
    openProviderKeys,
    editorOpen: Boolean(editor),
    start,
    startProgress: preflightAgent
      ? { agentId: preflightAgent, phase: startPhase }
      : undefined,
    notify,
    confirmChoice,
    openDeploymentConnection: (id) => {
      void request<{
        configured: boolean;
        installations: { installation_id: number }[];
      }>("/api/deployments/github")
        .then((settings) => {
          if (settings.configured && !settings.installations.length) {
            leaveFor(
              workspaceApi(
                `/api/integrations/github/start?agentId=${encodeURIComponent(id)}`,
              ),
            );
          } else {
            setDeploymentAgentId(id);
            setDialog("integrations");
          }
        })
        .catch((cause) =>
          setNotice(
            cause instanceof Error
              ? cause.message
              : "Could not load GitHub deployments.",
          ),
        );
    },
    openProjectFixSettings,
    fixesRevision,
    resumeLinearFindingId,
    clearResumeLinearFinding: () => setResumeLinearFindingId(undefined),
  };

  const companyAdmin = !!state.permissions?.includes("admin");
  const settingsSurface = (content: ReactNode) => (
    <DeferredContent>{content}</DeferredContent>
  );
  const closeSettings = () => navigate("findings");
  const noticeBanner =
    session === "expired" ? (
      <SessionNotice />
    ) : notice.message ? (
      <Banner id="notice" variant={notice.variant} title={notice.message} />
    ) : queueJoin ? (
      <Banner
        id="notice"
        className="session-notice"
        role={queueJoin === "pending" ? "status" : "alert"}
        variant={queueJoin === "pending" ? "default" : "error"}
        title={
          queueJoin === "pending"
            ? "Joining the findings queue…"
            : "Couldn’t join the queue."
        }
        action={
          queueJoin === "retry" && (
            <Banner.Action onClick={joinQueue}>Try again</Banner.Action>
          )
        }
      />
    ) : null;
  const sectionDetail = route.name === "workspace" ? route.detail : undefined;
  const [action, pid] = sectionDetail?.split(":") ?? [];
  const toGeneral = () => backToList("general");
  const inline = (id: string, content: ReactNode) => (
    <InlineId.Provider value={id}>{settingsSurface(content)}</InlineId.Provider>
  );
  const createAgent =
    route.name === "agents" &&
    route.create &&
    can("write") &&
    session !== "expired";
  const settingsPage =
    route.name === "workspace" ? (
      <DeferredContent>
        <WorkspaceSettingsPage
          key={currentWorkspace?.owner}
          section={route.section}
          back={
            lastPage.current?.owner === owner ? lastPage.current : undefined
          }
          personalMenu={personalMenu}
          notice={restartNotice ?? noticeBanner}
          more={settings.filter(
            ({ label, theme }) =>
              !theme &&
              ![
                "Connections",
                "Agent access",
                "AI provider keys",
                "Credentials",
                "Last 30 days",
                "Lux API tokens",
              ].includes(label) &&
              label !== "Workspace settings" &&
              !(label === "Usage and billing" && state.hosted),
          )}
          workspaceName={
            currentWorkspace ? workspaceName(currentWorkspace) : "Lux"
          }
          detail={sectionDetail}
          sections={[
            ...(state.hosted && can("read") && state.role !== "billing"
              ? scopedPages.map(([id, label]) => ({
                  id,
                  label,
                  content: (
                    <SettingsScope
                      page={id}
                      detail={sectionDetail}
                      state={state}
                      request={request}
                      edit={
                        can("write")
                          ? (agent) =>
                              openEditor({ type: "agent", id: agent.id })
                          : undefined
                      }
                      canConnect={can("credentials")}
                      render={(project, agent) => {
                        if (id === "verification")
                          return (
                            <>
                              <SettingsList label="Finding verification">
                                <VerificationSettings
                                  projectId={project.id}
                                  request={request}
                                  readOnly={!can("write")}
                                />
                              </SettingsList>
                              <p className="settings-list-note">
                                Automatic checks apply to new findings from
                                every agent in this project.
                              </p>
                              <SettingsList label="After merge">
                                <SettingsRow
                                  label="Check a merged fix"
                                  value="After merge or deployment"
                                />
                              </SettingsList>
                              <p className="settings-list-note">
                                A merge can start one paid check. Deployment
                                tracking delays the check until deployment.
                              </p>
                            </>
                          );
                        if (id === "triggers" && agent)
                          return (
                            <>
                              <SettingsList label="When it runs">
                                <SettingsRow
                                  label="Schedule"
                                  value={
                                    project.privateRepository?.lost
                                      ? "Off"
                                      : scheduleText(agent)
                                  }
                                  onClick={
                                    can("write")
                                      ? () =>
                                          openEditor({
                                            type: "agent",
                                            id: agent.id,
                                          })
                                      : undefined
                                  }
                                />
                                <DeploymentRow
                                  agentId={agent.id}
                                  request={request}
                                  revision={state.revision}
                                  open={
                                    can("write")
                                      ? () =>
                                          viewProps.openDeploymentConnection(
                                            agent.id,
                                          )
                                      : undefined
                                  }
                                />
                              </SettingsList>
                              <a href={`#agent/${agent.id}`}>Open agent</a>
                            </>
                          );
                        return inline(
                          "project-fix-settings",
                          <FixSettingsDialog
                            githubStart={connectionStart("fixes", project.id)}
                            projectId={project.id}
                            projectName={project.name}
                            section={id}
                            agentId={agent?.id}
                            agentName={agent?.name}
                            run={
                              agent && can("run")
                                ? () => start(agent.id, true, agent)
                                : undefined
                            }
                            readOnly={!can("admin") || !can("credentials")}
                            request={request}
                            onSaved={() => setFixesRevision((v) => v + 1)}
                            onClose={closeSettings}
                          />,
                        );
                      }}
                    />
                  ),
                }))
              : []),
            ...(workspaces?.actor
              ? [
                  {
                    id: "profile" as const,
                    label: "Profile",
                    content: (
                      <PersonalMenu
                        page
                        email={accountEmail}
                        profile={workspaces.profile}
                        save={updateProfile}
                        request={request}
                      />
                    ),
                  },
                ]
              : []),
            ...(can("admin")
              ? [
                  {
                    id: "general" as const,
                    label: "General",
                    ownHeading: !!pid && /^(edit|fix)$/.test(action!),
                    content:
                      pid && /^(edit|fix)$/.test(action!) ? (
                        <ProjectDetail
                          key={sectionDetail}
                          id={pid}
                          request={request}
                          render={(project) =>
                            action === "edit"
                              ? inline(
                                  "editor",
                                  <EditorDialog
                                    editor={{ type: "project", id: pid }}
                                    openProviderKeys={openProviderKeys}
                                    openConnections={() =>
                                      setDialog("integrations")
                                    }
                                    windowOpen={Boolean(
                                      providerKeyDialog || connectionsDialog,
                                    )}
                                    windows={null}
                                    state={{
                                      ...state,
                                      projects: [
                                        project,
                                        ...state.projects.filter(
                                          (x) => x.id !== pid,
                                        ),
                                      ],
                                    }}
                                    request={request}
                                    close={toGeneral}
                                    refresh={refresh}
                                    start={startSaved}
                                    notify={notify}
                                    confirmChoice={confirmChoice}
                                    onCreated={() => {}}
                                  />,
                                )
                              : inline(
                                  "project-fix-settings",
                                  <FixSettingsDialog
                                    githubStart={connectionStart("fixes")}
                                    projectName={project.name}
                                    projectId={pid}
                                    request={request}
                                    readOnly={!can("admin")}
                                    onSaved={() =>
                                      setFixesRevision((v) => v + 1)
                                    }
                                    onClose={toGeneral}
                                  />,
                                )
                          }
                        />
                      ) : (
                        settingsSurface(
                          <>
                            {companyAdmin ? (
                              <WorkspaceRename
                                request={request}
                                renamed={() => location.reload()}
                              />
                            ) : null}
                            <WorkspaceDialog
                              openProjectFixSettings={(id) =>
                                openDetail("general", "fix:" + id)
                              }
                              editProject={editProject}
                              state={state}
                              request={request}
                              close={closeSettings}
                              refresh={refresh}
                              notify={notify}
                              confirmChoice={confirmChoice}
                            />
                          </>,
                        )
                      ),
                  },
                ]
              : []),
            ...(state.hosted && can("read")
              ? [
                  {
                    id: "issue-tracking" as const,
                    label: "Issue tracking",
                    ownHeading: true,
                    content: (
                      <IssueSettings
                        key={currentWorkspace?.owner}
                        request={request}
                        edit={can("credentials")}
                        connecting={dialog === "integrations"}
                        connect={() => navigate("workspace/connections")}
                      />
                    ),
                  },
                ]
              : []),
            ...(state.hosted && can("credentials")
              ? [
                  {
                    id: "issue-access" as const,
                    label: "MCP access",
                    content: (
                      <IssueAccess
                        key={currentWorkspace?.owner}
                        request={request}
                        connect={() => navigate("workspace/agent-access")}
                      />
                    ),
                  },
                ]
              : []),
            ...(state.permissions && can("read")
              ? [
                  {
                    id: "members" as const,
                    label: "Members",
                    ownHeading: true,
                    content: settingsSurface(
                      <WorkspaceMembers
                        request={request}
                        actor={workspaces?.actor}
                        confirmChoice={confirmChoice}
                      />,
                    ),
                  },
                ]
              : []),
            ...(companyAdmin
              ? [
                  // Company single sign-on and directory sync are Clerk
                  // organization features.
                  ...(state.identity === "local"
                    ? []
                    : [
                        {
                          id: "security" as const,
                          label: "Sign-in and security",
                          content: settingsSurface(
                            <WorkspaceSecurity request={request} />,
                          ),
                        },
                      ]),
                  {
                    id: "service-accounts" as const,
                    label: "Service accounts",
                    content: settingsSurface(
                      <ServiceAccountsDialog
                        request={request}
                        close={closeSettings}
                      />,
                    ),
                  },
                ]
              : []),
            ...(can("credentials")
              ? [
                  {
                    id: "connections" as const,
                    label: "Connections",
                    content: inline(
                      "connections-dialog",
                      <ConnectionsDialog
                        manageTrackers={can("credentials")}
                        manageLinear={can("run") || can("admin")}
                        hosted={!!state.hosted}
                        agents={state.agents}
                        projects={state.projects}
                        canManageEmail={can("admin")}
                        request={request}
                        close={closeSettings}
                        notify={notify}
                      />,
                    ),
                  },
                ]
              : []),
            ...(state.hosted
              ? [
                  ...(can("admin")
                    ? [
                        {
                          id: "agent-access" as const,
                          label: "Agent access",
                          content: inline(
                            "agent-connections",
                            <AgentConnectionDialog
                              request={request}
                              close={closeSettings}
                            />,
                          ),
                        },
                      ]
                    : []),
                  ...(!state.permissions
                    ? [
                        {
                          id: "api-tokens" as const,
                          label: "Lux API tokens",
                          ownHeading: true,
                          content: inline(
                            "token-editor",
                            <TokenDialog
                              inline
                              operator={state.operator}
                              request={request}
                              close={closeSettings}
                            />,
                          ),
                        },
                      ]
                    : []),
                  ...(can("credentials")
                    ? [
                        {
                          id: "provider-keys" as const,
                          label: "AI provider keys",
                          content: inline(
                            "openai-editor",
                            <OpenAISettingsDialog
                              initialProvider={keyProvider}
                              model={state.model}
                              request={request}
                              close={closeSettings}
                              refresh={refresh}
                            />,
                          ),
                        },
                        {
                          id: "credentials" as const,
                          label: "Credentials",
                          content: inline(
                            "editor",
                            <EditorDialog
                              editor={{ type: "credential" }}
                              openProviderKeys={openProviderKeys}
                              openConnections={() => setDialog("integrations")}
                              windowOpen={Boolean(
                                providerKeyDialog || connectionsDialog,
                              )}
                              windows={null}
                              state={state}
                              request={request}
                              close={() => navigate("workspace/agent-access")}
                              refresh={refresh}
                              start={startSaved}
                              notify={notify}
                              confirmChoice={confirmChoice}
                              onCreated={() => {}}
                            />,
                          ),
                        },
                      ]
                    : []),
                ]
              : []),
            ...(can("read") && state.role !== "billing"
              ? [
                  {
                    id: "activity" as const,
                    label: "Last 30 days",
                    content: inline(
                      "activity",
                      <ActivityDialog
                        state={state}
                        request={request}
                        close={closeSettings}
                      />,
                    ),
                  },
                ]
              : []),
            ...(state.hosted && can("billing")
              ? [
                  {
                    id: "usage" as const,
                    label: "Usage and billing",
                    ownHeading: true,
                    content: settingsSurface(
                      <UsagePage
                        inline
                        state={state}
                        request={request}
                        manageCredits={() => setDialog("billing")}
                        manageLimits={() => navigate("workspace/general")}
                      />,
                    ),
                  },
                ]
              : []),
            ...(companyAdmin
              ? [
                  {
                    id: "policies" as const,
                    label: "Policies",
                    content: settingsSurface(
                      <WorkspacePolicyDialog
                        refresh={refresh}
                        request={request}
                        close={closeSettings}
                      />,
                    ),
                  },
                  {
                    id: "data" as const,
                    label: "Data and retention",
                    content: settingsSurface(
                      <WorkspaceDataDialog
                        request={request}
                        refresh={refresh}
                        close={closeSettings}
                      />,
                    ),
                  },
                  {
                    id: "audit" as const,
                    label: "Audit log",
                    content: settingsSurface(
                      <WorkspaceAuditDialog
                        request={request}
                        close={closeSettings}
                      />,
                    ),
                  },
                  {
                    id: "connectors" as const,
                    label: "Private connectors",
                    content: settingsSurface(
                      <ConnectorsDialog
                        request={request}
                        refresh={refresh}
                        close={closeSettings}
                      />,
                    ),
                  },
                ]
              : []),
          ]}
        />
      </DeferredContent>
    ) : null;
  const creationPage = createAgent ? (
    <main className="app-main agent-create">
      <header className="app-header">
        <BackLink href="#agents">Agents</BackLink>
      </header>
      <div className="page-shell">
        {restartNotice ?? noticeBanner}
        <div className="page-top">
          <div>
            <h1>Create agent</h1>
          </div>
        </div>
        {inline(
          "new-investigation",
          <InvestigationDialog
            key={state.investigationDraftKey}
            create={{
              configure: openProjectFixSettings,
              revision: fixesRevision,
            }}
            connect={() => leaveFor(connectionStart("investigation"))}
            state={state}
            request={request}
            refresh={refresh}
            start={startSaved}
            close={() => navigate("agents")}
            testApp={
              state.projects.some((project) => !projectRepository(project))
                ? () => {
                    navigate("agents");
                    setQuickStartOpen(true);
                  }
                : undefined
            }
            openProviderKeys={openProviderKeys}
            providerKeyDialog={null}
            company={!!currentWorkspace && !currentWorkspace.personal}
          />,
        )}
      </div>
    </main>
  ) : null;
  return frame(
    settings,
    settingsPage ?? creationPage ?? (
      <main
        data-session-expired={session === "expired" || undefined}
        className={
          findingSplit
            ? "app-main finding-split-page"
            : `${mainClassFor(route)}${split ? " agent-split-page" : ""}`
        }
      >
        {findingSplit ? (
          <div className="finding-list-pane">
            <DeferredContent
              placeholder={<RoutePlaceholder route={{ name: "findings" }} />}
            >
              <FindingsView
                {...viewProps}
                changes={findingChanges}
                beside={{
                  openId: route.name === "finding" ? route.id : undefined,
                  finding: openedFinding,
                  read: readFinding,
                }}
                findingChanged={() => {
                  findingChanged();
                  if (route.name === "finding") void refresh(true);
                }}
              />
            </DeferredContent>
          </div>
        ) : null}
        <FindingPane shown={findingSplit || route.name === "finding"}>
          {split ? (
            <AgentNavigator
              {...viewProps}
              hide={() => setShowAgents(false)}
              selectedId={route.id}
              search={search}
              setSearch={(value) => {
                setSearch(value);
                setRunPage(1);
              }}
            />
          ) : null}
          {backLink && !split ? (
            <header className="app-header">
              {backLink}
              {wide && route.name === "agent" ? (
                <Button variant="ghost" onClick={() => setShowAgents(true)}>
                  Show agents
                </Button>
              ) : null}
              {route.name === "run" ? (
                <div className="run-actions" ref={setRunActions} />
              ) : null}
            </header>
          ) : null}
          {route.name === "finding" ? (
            <FindingCrumbs
              id={route.id}
              back={findingReturn(origin)}
              beside={findingSplit}
              finding={openedFinding}
              origin={
                state.projects.find(
                  (project) => project.id === openedFinding?.projectId,
                )?.origin
              }
              request={request}
              notify={notify}
            />
          ) : null}
          <div className="page-shell">
            {noticeBanner}
            {![
              "agent",
              "reviews",
              "checks",
              "check",
              "findings",
              "search",
            ].includes(route.name) &&
            // A finding shows its own title, unless it could not be read.
            (route.name !== "finding" || findingUnavailable) ? (
              <section className="page-top">
                <div>
                  {title ? (
                    <h1>{title}</h1>
                  ) : (
                    <Placeholder width={280} size="title" />
                  )}
                </div>
                {route.name === "run" && detail?.run.id === route.id ? (
                  <StatusBadge value={detail.run.state} />
                ) : null}
                {route.name === "agents" &&
                can("write") &&
                state.agents.length > 0 ? (
                  <Button
                    id="new-agent"
                    className="primary-action"
                    icon={<PlusIcon />}
                    {...early(loadInvestigation)}
                    onClick={() => navigate("agents/create")}
                  >
                    Create agent
                  </Button>
                ) : null}
              </section>
            ) : null}
            {route.name !== "agent" &&
            route.name !== "findings" &&
            route.name !== "reviews" &&
            route.name !== "checks" &&
            (route.name !== "finding" || findingUnavailable) &&
            !restartDialog
              ? restartNotice
              : null}
            {route.name === "agents" && !state.agents.length && can("write") ? (
              <FirstInvestigation
                agentsPage
                restarting={
                  restartProvider === "repositories" ||
                  restartProvider === "investigation"
                }
                request={request}
                open={newInvestigation}
                canConnect={can("credentials")}
              />
            ) : null}
            {(route.name === "agents" && state.agents.length > 0) ||
            (route.name === "runs" && state.runs.length > 0) ? (
              <div className="toolbar filter-toolbar" data-runs>
                <div className="search-field">
                  <SearchIcon />
                  <Input
                    ref={searchInput}
                    aria-label="Search"
                    maxLength={200}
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
                {route.name === "agents" ? (
                  <AgentOrganizationControls
                    view={agentView}
                    sort={agentSort}
                    setView={(value) => {
                      setAgentView(value);
                      setRunPage(1);
                    }}
                    setSort={(value) => {
                      setAgentSort(value);
                      setRunPage(1);
                    }}
                  />
                ) : null}
                {route.name === "runs" ? (
                  <RunFilters
                    value={runFilters}
                    change={(next) => {
                      setRunFilters(next);
                      setRunPage(1);
                    }}
                  />
                ) : null}
                <span className="toolbar-refresh" ref={setRefreshSlot}>
                  {!state.bounded ? (
                    <ControlTooltip label="Refresh" placement="below">
                      <Button
                        variant="secondary"
                        shape="square"
                        aria-label={`Refresh ${route.name}`}
                        onClick={() => void refresh()}
                      >
                        <RefreshIcon />
                      </Button>
                    </ControlTooltip>
                  ) : null}
                </span>
              </div>
            ) : null}
            <div id="content">
              {starting ? null : <EarlyPages {...viewProps} />}
              <DeferredContent
                key={route.name}
                suspend={!["agents", "runs"].includes(route.name)}
                placeholder={
                  findingSplit && route.name === "findings" ? (
                    <div />
                  ) : (
                    <RoutePlaceholder route={route} />
                  )
                }
              >
                {starting ? (
                  <RoutePlaceholder route={route} />
                ) : findingSplit && route.name === "findings" ? (
                  <NoFindingSelected unread={marksRead ? unreadFindings : 0} />
                ) : route.name === "usage" ? (
                  <UsagePage
                    state={state}
                    request={request}
                    manageCredits={() => setDialog("billing")}
                    manageLimits={() => navigate("workspace/general")}
                  />
                ) : (
                  <WorkspaceView {...viewProps} />
                )}
              </DeferredContent>
            </div>
          </div>
        </FindingPane>
      </main>
    ),
    <>
      {regressionEditorId &&
      state.agents.find((agent) => agent.id === regressionEditorId) ? (
        <DeferredContent
          title="Regression test settings"
          close={() => setRegressionEditorId(undefined)}
        >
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
      {investigation && !refused ? (
        <DeferredContent
          title="New investigation"
          close={() => setInvestigation(undefined)}
        >
          <InvestigationDialog
            key={state.investigationDraftKey}
            connect={() => leaveFor(connectionStart("investigation"))}
            initial={investigation.initial}
            state={state}
            request={request}
            refresh={refresh}
            start={startSaved}
            close={() => setInvestigation(undefined)}
            testApp={
              state.projects.some((project) => !projectRepository(project))
                ? () => {
                    setInvestigation(undefined);
                    setQuickStartOpen(true);
                  }
                : undefined
            }
            openProviderKeys={openProviderKeys}
            providerKeyDialog={providerKeyDialog}
            company={!!currentWorkspace && !currentWorkspace.personal}
          />
        </DeferredContent>
      ) : null}
      {runningAppFor ? (
        <DeferredContent
          title="Running app"
          close={() => setRunningAppFor(undefined)}
        >
          <RunningAppDialog
            repository={runningAppFor}
            projects={state.projects}
            request={request}
            refresh={refresh}
            notify={notify}
            close={() => setRunningAppFor(undefined)}
          />
        </DeferredContent>
      ) : null}
      {quickStartOpen ? (
        <QuickStart
          request={request}
          refresh={refresh}
          sites={state.projects
            .filter((project) => !projectRepository(project))
            .map((project) => project.origin)}
          start={startSaved}
          close={() => setQuickStartOpen(false)}
          manual={({ task, origin }) => {
            setQuickStartOpen(false);
            const apps = state.projects.filter(
              (project) => !projectRepository(project),
            );
            openEditor({
              type: "agent",
              draft: {
                task,
                projectId: (
                  apps.find((project) => project.origin === origin) ?? apps[0]
                )?.id,
              },
            });
          }}
        />
      ) : null}
      {editor ? (
        <DeferredContent
          title={editorTitle(editor)}
          close={() => setEditor(undefined)}
        >
          <EditorDialog
            key={`${editor.type}-${editor.id ?? "new"}-${editor.copy ? "copy" : editor.rerun ? "rerun" : "edit"}`}
            editor={editor}
            openProviderKeys={openProviderKeys}
            openConnections={() => setDialog("integrations")}
            windowOpen={Boolean(providerKeyDialog || connectionsDialog)}
            windows={
              <>
                {providerKeyDialog}
                {connectionsDialog}
              </>
            }
            state={state}
            request={request}
            close={() => setEditor(undefined)}
            refresh={refresh}
            start={startSaved}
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
      {dialog === "search" ? (
        <Suspense fallback={null}>
          <Palette
            state={state}
            owner={workspaces?.current}
            request={request}
            close={() => setDialog(undefined)}
            actions={[
              ...navigationItems.map((item) => ({
                label: item.label,
                icon: <item.icon />,
                select: () => openSection(item.path),
              })),
              ...settings.map(({ label, icon, select }) => ({
                label,
                icon,
                select,
              })),
              {
                label: "Enter a command",
                icon: <CommandIcon />,
                select: () => setDialog("command"),
              },
            ]}
          />
        </Suspense>
      ) : null}
      {dialog === "activity" ? (
        <DeferredContent
          title="Last 30 days"
          close={() => setDialog(undefined)}
        >
          <ActivityDialog
            state={state}
            request={request}
            close={() => setDialog(undefined)}
          />
        </DeferredContent>
      ) : null}
      {dialog === "command" ? (
        <DeferredContent title="Command" close={() => setDialog(undefined)}>
          <AdvancedCommandDialog
            request={request}
            refresh={refresh}
            close={() => setDialog(undefined)}
          />
        </DeferredContent>
      ) : null}
      {dialog === "connections" ? (
        <DeferredContent
          title="Agent access"
          close={() => setDialog(undefined)}
        >
          <AgentConnectionDialog
            request={request}
            close={() => setDialog(undefined)}
          />
        </DeferredContent>
      ) : null}
      {dialog === "tokens" ? (
        <DeferredContent
          title="Lux API tokens"
          close={() => setDialog(undefined)}
        >
          <TokenDialog
            operator={state.operator}
            request={request}
            close={() => setDialog(undefined)}
          />
        </DeferredContent>
      ) : null}
      {!editor && providerKeyDialog}
      {dialog === "billing" ? (
        <DeferredContent
          title="Credits"
          close={() => {
            setBillingReturn(undefined);
            setDialog(undefined);
          }}
        >
          <BillingDialog
            request={request}
            returned={billingReturn}
            close={() => {
              setBillingReturn(undefined);
              setDialog(undefined);
            }}
          />
        </DeferredContent>
      ) : null}
      {editor ? null : connectionsDialog}
      {dialog === "fixes" && fixProjectId ? (
        <DeferredContent
          title="Automatic fixes"
          close={() => setDialog(undefined)}
        >
          <FixSettingsDialog
            githubStart={connectionStart("fixes")}
            readOnly={!allowed(state, "admin")}
            projectId={fixProjectId}
            projectName={
              state.projects.find((project) => project.id === fixProjectId)
                ?.name
            }
            request={request}
            onSaved={() => setFixesRevision((value) => value + 1)}
            onClose={() => setDialog(undefined)}
          />
        </DeferredContent>
      ) : null}
      {modelSwitch ? (
        <DeferredContent
          title="Use Claude with Lux credits?"
          close={() => setModelSwitch(undefined)}
        >
          <SwitchModelDialog
            agent={modelSwitch.agent}
            model={modelSwitch.model}
            addKey={
              allowed(state, "credentials")
                ? () => {
                    setModelSwitch(undefined);
                    openProviderKeys(modelProvider(modelSwitch.agent.model));
                  }
                : undefined
            }
            switched={() => {
              const { agent, model } = modelSwitch;
              setModelSwitch(undefined);
              void refresh();
              startSaved({ ...agent, model, providerKeyId: undefined });
            }}
            request={request}
            close={() => setModelSwitch(undefined)}
          />
        </DeferredContent>
      ) : null}
      {preflightAgent ? (
        <DeferredContent
          title="Start run"
          close={() => {
            preflightRef.current = "";
            setPreflightAgent("");
            setNotice("");
          }}
        >
          <PreflightDialog
            agentId={preflightAgent}
            review={reviewBillingKey}
            credits={preflightCredits.offered}
            preferCredits={preflightCredits.preferred}
            buyCredits={
              allowed(state, "billing")
                ? () => {
                    preflightRef.current = "";
                    setPreflightAgent("");
                    setDialog("billing");
                  }
                : undefined
            }
            onProgress={setStartPhase}
            request={request}
            close={() => {
              preflightRef.current = "";
              setPreflightAgent("");
              setNotice("");
            }}
            queued={() => void refresh()}
          />
        </DeferredContent>
      ) : null}
      {confirmation ? (
        <DeferredContent
          title={confirmation.title}
          close={() => closeConfirmation(false)}
        >
          <ConfirmDialog
            confirmation={confirmation}
            close={closeConfirmation}
          />
        </DeferredContent>
      ) : null}
    </>,
  );
}

// The search page, with its field ready to type in.
function openSearch() {
  const field = document.querySelector<HTMLInputElement>(".search-page input");
  if (field) {
    field.focus();
    field.select();
  } else navigate(searchPath());
}

function sectionFor(route: Route) {
  return route.name === "run" || route.name === "logs"
    ? "runs"
    : route.name === "finding"
      ? "findings"
      : route.name === "agent"
        ? "agents"
        : route.name === "check" || route.name === "checks"
          ? "reviews"
          : route.name;
}

function backLinkFor(route: Route) {
  if (route.name === "run") return <BackLink href="#runs">All runs</BackLink>;
  if (route.name === "logs")
    return route.finding ? (
      <BackLink href={findingHref(route.finding)}>Back to finding</BackLink>
    ) : (
      <BackLink href={`#run/${route.id}`}>Back to run</BackLink>
    );
  if (route.name === "agent")
    return <BackLink href="#agents">All agents</BackLink>;
  return null;
}

// Open or folded, as it was last left on this device.
function useRemembered(key: string) {
  const [open, setOpen] = useState(true);
  useLayoutEffect(() => {
    try {
      if (localStorage.getItem(key) === "false") setOpen(false);
    } catch {
      // Without storage it starts open.
    }
  }, [key]);
  const change = useCallback(
    (next: boolean) => {
      setOpen(next);
      try {
        localStorage.setItem(key, String(next));
      } catch {
        // It still folds for this visit.
      }
    },
    [key],
  );
  return [open, change] as const;
}

// Navigation and settings. Identical while loading and after, so the frame
// never moves when data arrives.
function WorkspaceFrame({
  personalMenu,
  slug,
  starting,
  csrf,
  session,
  section,
  actions,
  accountAction,
  projects,
  counts,
  switcher,
  search,
  newRun,
  children,
}: {
  slug?: string;
  personalMenu?: ReactNode;
  /** The page in the address is not known yet. */
  starting: boolean;
  csrf?: string;
  session?: string;
  section: string;
  actions: SettingsAction[];
  accountAction?: ReactElement;
  projects?: SidebarProjectsProps;
  counts?: { findings: number; runs: number };
  /** The workspace button and its menu. Lux's mark until they load. */
  switcher?: ReactNode;
  search?: () => void;
  newRun?: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useRemembered("lux-sidebar-open");
  const projectGroup = useRemembered("lux-projects-open");
  const visibleProject =
    open &&
    projectGroup[0] &&
    projects?.items.some((item) => item.id === projects.selected)
      ? projects.selected
      : "";
  const ready = useClientReady();
  // On a phone the sidebar is a drawer, which never starts open.
  const phone = useMediaQuery("(max-width: 899px)");
  const [drawer, setDrawer] = useState(false);
  const header = (
    <>
      <div className="frame-workspace">
        {switcher ?? (
          <a className="app-brand" href="#findings" aria-label="Lux home">
            <img src="/logo.png" alt="" width={36} height={36} />
            <span className="app-brand-label">Lux</span>
          </a>
        )}
      </div>
      {newRun}
      {search ? (
        <ControlTooltip label="Search" portal placement="below">
          <ArcButton
            variant="ghost"
            shape="square"
            className="frame-action"
            aria-label="Search"
            aria-keyshortcuts="/"
            aria-current={section === "search" ? "page" : undefined}
            disabled={!ready}
            onPointerEnter={() => void loadSearch().catch(() => undefined)}
            icon={<SearchIcon size={17} />}
            onClick={() => {
              setDrawer(false);
              search();
            }}
          />
        </ControlTooltip>
      ) : null}
    </>
  );
  return (
    <HistoryProvider scope={csrf || "loading"}>
      <Sidebar.Provider
        key={session}
        className={starting ? "lux-workspace starting" : "lux-workspace"}
        open={phone ? drawer : section === "workspace" || open}
        onOpenChange={phone ? setDrawer : setOpen}
        mobileBreakpoint={900}
        animationDuration={220}
        // Starts moving on the click and settles gently, without a stall.
        style={{
          "--sidebar-width": "calc(var(--u) * 13.5)",
          "--sidebar-easing": "cubic-bezier(0.4, 0, 0.2, 1)",
        }}
      >
        {section !== "workspace" || phone ? (
          <WorkspaceSidebar
            personalMenu={personalMenu}
            slug={slug}
            starting={starting}
            section={section}
            projects={projects && { ...projects, projectGroup }}
            counts={counts}
            header={header}
            search={search}
          />
        ) : null}
        <header className="mobile-topbar">{header}</header>
        <MobileNavigation
          personalMenu={personalMenu}
          slug={slug}
          starting={starting}
          section={section}
          actions={actions}
          accountAction={accountAction}
        />
        <VisibleSidebarProject.Provider value={phone ? "" : visibleProject}>
          {children}
        </VisibleSidebarProject.Provider>
        {starting ? (
          <>
            <StartingPage />
            {/* The browser can still reveal this if the app never starts. */}
            <div className="slow-notice startup-notice" role="status">
              <span>This is taking longer than usual.</span>
              <a data-startup-reload="" href="">
                Reload
              </a>
            </div>
          </>
        ) : null}
      </Sidebar.Provider>
    </HistoryProvider>
  );
}

/**
 * Any page before its name is known. web/workspace.css shows it in place of the
 * server's Findings when the address names another page.
 */
function StartingPage() {
  useLayoutEffect(() => keepServerPlaceholders, []);
  return (
    <div className="app-main starting-page">
      <div className="page-shell">
        <BootTitle width={120} />
        <PlaceholderRows label="Loading your workspace" />
      </div>
    </div>
  );
}

function OnboardingPlaceholder() {
  return (
    <div className="onboarding">
      <div className="onboarding-top" />
      <main className="onboarding-body">
        <Pending label="Loading">
          <Placeholder width="64%" />
          <Placeholder width="42%" />
        </Pending>
      </main>
    </div>
  );
}

function mainClassFor(route: Route) {
  return `app-main${route.name === "run" ? " run-page" : ""}${route.name === "reviews" ? " review-page" : ""}${route.name === "check" ? " check-page" : ""}${["findings", "search"].includes(route.name) ? " findings-inbox-page" : ""}`;
}

// Only the browser reads the cookie. This also renders on the server, when the
// first load fails there.
const noSubscription = () => () => {};
function OpenPersonalWorkspace() {
  const inCompany = useSyncExternalStore(
    noSubscription,
    () =>
      openWorkspace()?.startsWith("workspace:") ??
      document.cookie.includes("lux_workspace="),
    () => false,
  );
  return inCompany ? (
    <Button onClick={() => selectWorkspace("", true)}>
      Open personal workspace
    </Button>
  ) : null;
}

/**
 * The right side of Findings on wide screens; elsewhere, just the page. A
 * finding keeps it at every width, so resizing never closes what is open in it.
 */
function FindingPane({
  shown,
  children,
}: {
  shown: boolean;
  children: ReactNode;
}) {
  return shown ? (
    <div className="finding-pane finding-page-main">{children}</div>
  ) : (
    children
  );
}

function NoFindingSelected({ unread }: { unread?: number }) {
  return (
    <div className="finding-none">
      <BugIcon size={88} strokeWidth={0.4} />
      {/* Empty until the count is known, so the text never changes its mind. */}
      <p>
        {unread === undefined
          ? null
          : unread
            ? `${unread} unread ${unread === 1 ? "finding" : "findings"}`
            : "No finding selected"}
      </p>
    </div>
  );
}

function BootPage({
  route,
  backLink,
  loading = false,
  children,
}: {
  route: Route;
  backLink: ReactNode;
  /** The page itself is on its way, not a message in its place. */
  loading?: boolean;
  children: ReactNode;
}) {
  // The server does not know the screen's width, so CSS leaves out the side a
  // narrow one has no room for.
  if (loading && (route.name === "findings" || route.name === "finding"))
    return (
      <main className="app-main finding-split-page" aria-busy="true">
        {route.name === "findings" ? (
          <>
            <div className="finding-list-pane">{children}</div>
            <div className="finding-pane" data-wide-only />
          </>
        ) : (
          <>
            <div className="finding-list-pane" data-wide-only>
              <FindingListPlaceholder />
            </div>
            <div className="finding-pane finding-page-main">
              <div className="finding-bar" />
              <div className="page-shell">{children}</div>
            </div>
          </>
        )}
      </main>
    );
  return (
    <main
      className={loading ? mainClassFor(route) : "app-main"}
      aria-busy="true"
    >
      <FindingPane shown={route.name === "finding"}>
        {route.name === "finding" ? (
          <div className="finding-bar" />
        ) : backLink ? (
          <header className="app-header">{backLink}</header>
        ) : null}
        <div className="page-shell">{children}</div>
      </FindingPane>
    </main>
  );
}

/** The workspace frame while the server is still loading workspace data. */
export function WorkspaceLoading({ slug }: { slug?: string } = {}) {
  const [route, setRoute, starting] = useRoute();
  useEffect(() => {
    const read = () => setRoute(routeFromLocation(window.location));
    read();
    window.addEventListener("hashchange", read);
    // Reviews has a path of its own.
    window.addEventListener("popstate", read);
    return () => {
      window.removeEventListener("hashchange", read);
      window.removeEventListener("popstate", read);
    };
  }, []);
  useLayoutEffect(
    () => () => {
      // Still in the page at this point.
      const link = document.activeElement;
      const bar = [".mobile-menu-bar", ".lux-sidebar"].find((selector) =>
        link?.closest(selector),
      );
      // The workspace name arrives with the data, changing the link's href.
      focusedLink = bar && link?.id ? `#${CSS.escape(link.id)}` : "";
    },
    [],
  );
  // Another page can open while this one still waits.
  const shownRoute = useRef(route.name);
  shownRoute.current = route.name;
  useLayoutEffect(
    () => () => {
      // Not when the frame itself goes: its placeholders may never have shown.
      if (shownRoute.current !== route.name) handOver();
    },
    [route.name],
  );
  const slow = useSlow(true);
  return (
    <WorkspaceFrame
      slug={slug}
      starting={starting}
      section={sectionFor(route)}
      // Not loaded yet, but the Findings row gives way to an open one.
      projects={
        starting
          ? undefined
          : {
              items: [],
              selected: projectInAddress(),
              href: projectHref,
              open: () => undefined,
            }
      }
      actions={[]}
    >
      <BootPage route={route} backLink={backLinkFor(route)} loading>
        <WorkspaceBoot
          route={route}
          slow={slow}
          retry={() => window.location.reload()}
        />
      </BootPage>
    </WorkspaceFrame>
  );
}

// Unknown until the finding loads when it is not on the first page.
const findingTitle = (state: State, id: string) =>
  state.findings.find((finding) => finding.id === id)?.title;

function pageCopy(
  route: Route,
  state: State,
  detail?: Detail,
): { title?: string } {
  if (route.name === "finding") return { title: findingTitle(state, route.id) };
  if (["reviews", "checks", "check"].includes(route.name))
    return { title: "Reviews" };
  if (route.name === "usage") return { title: "Usage and billing" };
  if (route.name === "findings")
    return {
      title: "Findings",
    };
  if (route.name === "runs")
    return {
      title: "Runs",
    };
  if (route.name === "search") return { title: "Search" };
  if (route.name === "workspace") return { title: "Settings" };
  if (route.name === "logs")
    return {
      title: "Logs",
    };
  if (route.name === "run")
    return {
      title:
        detail?.run.pullRequest?.title ??
        detail?.run.snapshot.agent.name ??
        state.runs.find((run) => run.id === route.id)?.agentName,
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

type SidebarProjectsProps = {
  items: State["projects"];
  selected: string;
  href: (id: string) => string;
  open: (id: string) => void;
  /** Absent when the person's role cannot add one. */
  add?: () => void;
};

// The findings of one project, one click away.
function SidebarProjects({
  items,
  selected,
  href,
  open: openProject,
  add,
  projectGroup: [shown, setShown],
}: SidebarProjectsProps & { projectGroup: ReturnType<typeof useRemembered> }) {
  const { isMobile, setOpenMobile } = useSidebar();
  if (!items.length && !add) return null;
  return (
    <Sidebar.Group className="sidebar-projects">
      <div className="sidebar-projects-heading">
        <ArcButton
          variant="ghost"
          aria-expanded={shown}
          onClick={() => setShown(!shown)}
        >
          <span>Projects</span>
          <FoldIcon />
        </ArcButton>
        {add ? (
          <ControlTooltip label="Add repository" portal>
            <ArcButton
              variant="ghost"
              shape="square"
              aria-label="Add repository"
              icon={<PlusIcon size={17} />}
              onClick={add}
            />
          </ControlTooltip>
        ) : null}
      </div>
      {shown ? (
        <Sidebar.Menu>
          {items.map((project) => (
            <Sidebar.MenuItem key={project.id}>
              <ControlTooltip label={project.name} portal onlyWhenClipped>
                <Sidebar.MenuButton
                  icon={FolderIcon}
                  active={selected === project.id}
                  aria-current={selected === project.id ? "page" : undefined}
                  href={href(project.id)}
                  onClick={follow(() => {
                    openProject(project.id);
                    if (isMobile) setOpenMobile(false);
                  })}
                >
                  <span className="project-name" data-tooltip-label="">
                    {project.name}
                  </span>
                </Sidebar.MenuButton>
              </ControlTooltip>
            </Sidebar.MenuItem>
          ))}
        </Sidebar.Menu>
      ) : null}
    </Sidebar.Group>
  );
}

function WorkspaceSidebar({
  personalMenu,
  slug,
  starting,
  section,
  projects,
  counts,
  header,
  search,
}: {
  personalMenu?: ReactNode;
  slug?: string;
  starting: boolean;
  section: string;
  projects?: ComponentProps<typeof SidebarProjects>;
  counts?: { findings: number; runs: number };
  header: ReactNode;
  search?: () => void;
}) {
  const { isMobile, openMobile, setOpenMobile, open, toggleSidebar } =
    useSidebar();
  useEffect(() => {
    if (!isMobile || !openMobile) return;
    // The drawer focuses its first button on the next frame. Return focus
    // after React has finished restoring the selection on close.
    const opener = document.activeElement;
    const address = window.location.href;
    return () => {
      // Search owns focus, including when its field is already on screen.
      if (document.activeElement?.closest(".search-page")) return;
      if (address !== window.location.href) {
        document
          .querySelector<HTMLElement>(".mobile-topbar .workspace-switcher")
          ?.focus();
      } else if (opener instanceof HTMLElement && opener.isConnected) {
        opener.focus();
      }
    };
  }, [isMobile, openMobile]);
  const go = (path: (typeof navigationItems)[number]["path"]) => {
    openSection(path);
    if (isMobile) setOpenMobile(false);
  };
  useEffect(() => {
    const toggle = (event: KeyboardEvent) => {
      if (event.key !== "[" && event.key !== "/") return;
      if (!pageKey(event)) return;
      if (event.key === "/") {
        if (isMobile && search) setOpenMobile(false);
        return;
      }
      event.preventDefault();
      toggleSidebar();
    };
    document.addEventListener("keydown", toggle, true);
    return () => document.removeEventListener("keydown", toggle, true);
  }, [toggleSidebar, isMobile, setOpenMobile, search]);
  // What the number beside a page counts.
  const counted: Partial<
    Record<(typeof navigationItems)[number]["path"], [number, string]>
  > = {
    findings: [counts?.findings ?? 0, "unread"],
    runs: [counts?.runs ?? 0, "waiting on you"],
  };
  return (
    <Sidebar
      className="lux-sidebar"
      onKeyDown={isMobile && openMobile ? containTabFocus : undefined}
    >
      <Sidebar.Header>{header}</Sidebar.Header>
      <Sidebar.Content>
        <Sidebar.Group>
          <Sidebar.Menu>
            {navigationItems.map((item) => {
              const [count, noun] = counted[item.path] ?? [0, ""];
              const active =
                section === item.path &&
                !(item.path === "findings" && projects?.selected);
              return (
                <Sidebar.MenuButton
                  key={item.path}
                  id={`${item.path}-nav`}
                  icon={item.icon}
                  active={active}
                  aria-current={active && !starting ? "page" : undefined}
                  tooltip={item.label}
                  aria-description={count ? `${count} ${noun}` : undefined}
                  onPointerEnter={() => prefetchSection(item.path)}
                  onFocus={() => prefetchSection(item.path)}
                  href={sectionHref(item.path, slug)}
                  onClick={follow(() => go(item.path))}
                >
                  {item.label}
                  {count ? (
                    <span
                      className="nav-count"
                      aria-hidden="true"
                      title={`${count} ${noun}`}
                    >
                      <Readout value={count} />
                    </span>
                  ) : null}
                </Sidebar.MenuButton>
              );
            })}
          </Sidebar.Menu>
        </Sidebar.Group>
        {projects ? <SidebarProjects {...projects} /> : null}
      </Sidebar.Content>
      <Sidebar.Footer>
        {open ? personalMenu : null}
        {/* The workspace menu and the [ key collapse it; this brings it back. */}
        {open ? null : (
          <ControlTooltip label="Expand sidebar" portal>
            <Sidebar.Trigger />
          </ControlTooltip>
        )}
      </Sidebar.Footer>
    </Sidebar>
  );
}

type SettingsAction = {
  label: string;
  icon?: ReactNode;
  detail?: string;
  separator?: boolean;
  /** Also in the workspace menu's preferences. */
  theme?: boolean;
  /** Starts loading what it opens. */
  early?: ReturnType<typeof early>;
  select: () => void;
};

// The first settings section this person's role may open.
const workspaceSettingsRoute = (state: State) =>
  !state.permissions || state.permissions.includes("admin")
    ? "workspace/general"
    : "workspace/members";

function workspaceSettingsActions(
  state: State,
  setDialog: (name: DialogName) => void,
  openEditor: (editor: EditorState) => void,
  newInvestigation: () => void,
): SettingsAction[] {
  return [
    {
      label: "Usage and billing",
      icon: <BillingIcon />,
      early: early(loadUsage),
      select: () => navigate(state.hosted ? "workspace/usage" : "usage"),
    },
    {
      label: "Workspace settings",
      icon: <SettingsIcon />,
      early: early(settingsCode(state)),
      select: () => navigate(workspaceSettingsRoute(state)),
    },
    ...(state.hosted
      ? [
          {
            label: "Agent access",
            icon: <AgentIcon />,
            early: early(loadAgentAccess),
            select: () => navigate("workspace/agent-access"),
          },
          ...(state.permissions
            ? []
            : [
                {
                  label: "Lux API tokens",
                  icon: <TokenIcon />,
                  select: () => navigate("workspace/api-tokens"),
                },
              ]),
          {
            label: "AI provider keys",
            icon: <KeyIcon />,
            early: early(loadDialogs),
            select: () => navigate("workspace/provider-keys"),
          },
          {
            label: "Credentials",
            icon: <KeyIcon />,
            select: () => navigate("workspace/credentials"),
          },
        ]
      : []),
    {
      label: "Connections",
      icon: <ConnectionIcon />,
      early: early(loadConnections),
      select: () => navigate("workspace/connections"),
    },
    // On a self-hosted server the owner's password is a server setting.
    ...(state.identity === "local" && !state.operator
      ? [
          {
            label: "Change password",
            icon: <KeyIcon />,
            select: () => window.location.assign("/account/password"),
          },
        ]
      : []),
    {
      label: "Add repository",
      icon: <PlusIcon />,
      separator: true,
      early: early(loadInvestigation),
      select: newInvestigation,
    },
    {
      label: "Add a running app",
      icon: <AppIcon />,
      select: () => openEditor({ type: "project" }),
    },
  ].filter((action) => {
    const permissions: Record<string, string | undefined> = {
      "Usage and billing": "billing",
      "Agent access": "admin",
      "Workspace settings": "read",
      "Lux API tokens": "admin",
      "AI provider keys": "credentials",
      Credentials: "credentials",
      Connections: "credentials",
      "Add repository": "write",
      "Add a running app": "write",
    };
    const permission = permissions[action.label];
    return (
      !state.permissions ||
      !permission ||
      state.permissions.includes(permission)
    );
  });
}

function MobileNavigation({
  personalMenu,
  slug,
  starting,
  section,
  actions,
  accountAction,
}: {
  personalMenu?: ReactNode;
  slug?: string;
  starting: boolean;
  section: string;
  actions: SettingsAction[];
  accountAction?: ReactElement;
}) {
  const { isMobile } = useSidebar();
  const ready = useClientReady();
  const [view, setView] = useState<
    | { name: "closed" }
    | { name: "settings" }
    | { name: "selecting"; action: SettingsAction }
  >({ name: "closed" });
  const [panel, setPanel] = useState<HTMLDivElement | null>(null);
  useInertBackground(panel);
  useEffect(() => setView({ name: "closed" }), [section, isMobile]);
  return (
    <Dialog.Root
      open={view.name === "settings"}
      onOpenChange={(open) =>
        setView(open ? { name: "settings" } : { name: "closed" })
      }
      onOpenChangeComplete={(open) => {
        if (!open && view.name === "selecting") {
          // Let Settings release focus before opening its destination dialog.
          const action = view.action;
          setView({ name: "closed" });
          action.select();
        }
      }}
    >
      <nav className="mobile-menu" aria-label="Mobile navigation">
        <div className="mobile-menu-shell">
          <div className="mobile-menu-bar">
            {navigationItems.map((item) => (
              <a
                key={item.path}
                id={`mobile-${item.path}-nav`}
                href={sectionHref(item.path, slug)}
                data-active={section === item.path || undefined}
                aria-current={
                  section === item.path && !starting ? "page" : undefined
                }
                onPointerEnter={() => prefetchSection(item.path)}
                onFocus={() => prefetchSection(item.path)}
                onClick={follow(() => {
                  setView({ name: "closed" });
                  openSection(item.path);
                })}
              >
                <item.icon />
                <span>{item.label}</span>
              </a>
            ))}
            <Dialog.Trigger
              type="button"
              disabled={!ready || !(actions.length || accountAction)}
            >
              <SettingsIcon />
              <span>Settings</span>
            </Dialog.Trigger>
          </div>
        </div>
      </nav>
      <Dialog className="mobile-settings-dialog">
        <div
          ref={setPanel}
          id="mobile-menu-panel"
          className="mobile-menu-panel"
          onKeyDown={containTabFocus}
        >
          <div className="mobile-settings-heading">
            <Dialog.Title>Settings</Dialog.Title>
            <Dialog.Close
              aria-label="Close Settings"
              render={
                <Button type="button" variant="ghost">
                  Close
                </Button>
              }
            />
          </div>
          <div className="mobile-settings-actions">
            {actions.map((action) => (
              // design-system: native button: each mobile menu row is a full-width target.
              <button
                className="mobile-menu-row"
                key={action.label}
                type="button"
                {...action.early}
                onClick={() => setView({ name: "selecting", action })}
              >
                {action.icon}
                <span>
                  {action.label}
                  {action.detail ? <small>{action.detail}</small> : null}
                </span>
              </button>
            ))}
            {personalMenu}
            {accountAction ? (
              <div
                className="mobile-menu-account"
                onClick={() => setView({ name: "closed" })}
              >
                {accountAction}
              </div>
            ) : null}
          </div>
        </div>
      </Dialog>
    </Dialog.Root>
  );
}

function WorkspaceView(props: {
  restartNotice?: ReactNode;
  route: Route;
  detailError?: DetailLoadError;
  accountEmail?: string;
  signOut?: () => void;
  runActions: HTMLDivElement | null;
  returnFindingId?: string;
  returnDisclosures?: Record<string, boolean>;
  state: State;
  detail?: Detail;
  queueFinding?: FindingQueueDetail;
  search: string;
  setSearch: (value: string) => void;
  clearSearch: () => void;
  projectFilter: string;
  setProjectFilter: (value: string) => void;
  agentView: AgentStatus;
  agentSort: AgentListOrder;
  runFilters: RunHistoryFilters;
  runPage: number;
  setRunPage: (page: number) => void;
  runTab: string;
  setRunTab: (tab: string) => void;
  request: RequestFn;
  act: (action: () => Promise<void>) => Promise<void>;
  refresh: (forceQueueFinding?: boolean) => Promise<void>;
  /** The open company workspace, or nothing in a personal one. */
  companyName?: string;
  /** Called after a change that can move findings between lists. */
  findingChanged?: () => void;
  findingRead?: (id: string) => void;
  refreshSlot?: HTMLElement | null;
  openProviderKeys: OpenProviderKeys;
  openEditor: (editor: EditorState) => void;
  newInvestigation: (initial?: RepositoryChoice) => void;
  /** Opens the running app settings of a repository. */
  openRunningApp: (repository: string) => void;
  buyCredits: () => void;
  editorOpen: boolean;
  start: (id: string, review?: boolean) => void;
  startProgress?: RunStartProgress;
  notify: (message: string) => void;
  confirmChoice: (
    title: string,
    description: string,
    action?: string,
    destructive?: boolean,
  ) => Promise<boolean>;
  openDeploymentConnection: (agentId: string) => void;
  openProjectFixSettings: (projectId: string) => void;
  fixesRevision: number;
  resumeLinearFindingId?: string;
  clearResumeLinearFinding: () => void;
  reviewer?: { name: string; photo?: string | null };
  /** The open workspace, for links that name it. */
  workspaceOwner?: string;
}) {
  if (props.route.name === "reviews")
    return (
      <Reviews
        restartNotice={props.restartNotice}
        request={props.request}
        location={props.route}
        reviewer={props.reviewer}
        canDecide={
          !props.state.permissions || props.state.permissions.includes("admin")
        }
      />
    );
  const canEdit =
    !props.state.permissions || props.state.permissions.includes("run");
  if (props.route.name === "checks")
    return (
      <CheckList
        restartNotice={props.restartNotice}
        agents={props.state.agents}
        request={props.request}
        canEdit={canEdit}
      />
    );
  if (props.route.name === "check")
    return (
      <CheckPage
        key={props.route.id}
        id={props.route.id}
        request={props.request}
        notify={props.notify}
        canEdit={canEdit}
      />
    );
  if (props.route.name === "run")
    return props.detail ? (
      <DetailPage placeholder={<RunPlaceholder />}>
        <RunView key={props.detail.run.id} {...props} detail={props.detail} />
      </DetailPage>
    ) : props.detailError?.id === props.route.id ? (
      <DetailUnavailable
        kind="run"
        error={props.detailError}
        retry={() => props.refresh()}
        hosted={Boolean(props.state.hosted)}
        accountEmail={props.accountEmail}
        signOut={props.signOut}
      />
    ) : (
      <Waiting retry={() => props.refresh()}>
        <RunPlaceholder />
      </Waiting>
    );
  if (props.route.name === "agent")
    return (
      <DetailPage placeholder={<AgentPlaceholder />}>
        <AgentView key={props.route.id} {...props} id={props.route.id} />
      </DetailPage>
    );
  if (props.route.name === "logs")
    return (
      <RunLogs
        key={`${props.route.id}:${props.route.finding || ""}`}
        runId={props.route.id}
        findingId={props.route.finding}
        record={props.route.record}
        request={props.request}
        notify={props.notify}
      />
    );
  if (props.route.name === "finding")
    return props.queueFinding?.finding.id === props.route.id ? (
      <DetailPage
        placeholder={
          <FindingPlaceholder
            title={props.queueFinding.finding.title}
            code={!!props.queueFinding.finding.sourceCode}
          />
        }
      >
        <FindingView
          key={props.route.id}
          {...props}
          queueFinding={props.queueFinding}
          id={props.route.id}
        />
      </DetailPage>
    ) : props.detailError?.id === props.route.id ? (
      <DetailUnavailable
        kind="finding"
        error={props.detailError}
        retry={() => props.refresh(true)}
        hosted={Boolean(props.state.hosted)}
        accountEmail={props.accountEmail}
        signOut={props.signOut}
      />
    ) : (
      <Waiting retry={() => props.refresh(true)}>
        <FindingPlaceholder title={findingTitle(props.state, props.route.id)} />
      </Waiting>
    );
  if (props.route.name === "findings") return <FindingsView {...props} />;
  if (props.route.name === "search") return <SearchView {...props} />;
  if (props.route.name === "runs") return <RunsView {...props} />;
  return <AgentsView {...props} />;
}

type DetailLoadError = { id: string; notFound: boolean; message: string };
const detailLoadError = (id: string, cause: unknown): DetailLoadError => ({
  id,
  notFound: (cause as { status?: number }).status === 404,
  message: cause instanceof Error ? cause.message : "Cannot reach Lux.",
});

// The page for a run or finding that could not be read.
function DetailUnavailable({
  kind,
  error,
  retry,
  hosted,
  accountEmail,
  signOut,
}: {
  kind: "run" | "finding";
  error: DetailLoadError;
  retry: () => Promise<void>;
  hosted: boolean;
  accountEmail?: string;
  signOut?: () => void;
}) {
  const [retrying, setRetrying] = useState(false);
  return (
    <ArcEmptyState
      icon={<WarningIcon size={20} />}
      title={
        error.notFound
          ? `${kind === "run" ? "Run" : "Finding"} not found`
          : `Can't load this ${kind}`
      }
      action={
        <div className="empty-actions">
          <ArcButton
            variant="secondary"
            loading={retrying}
            onClick={() => {
              setRetrying(true);
              void retry().finally(() => setRetrying(false));
            }}
          >
            Try again
          </ArcButton>
          {error.notFound && hosted && signOut ? (
            <ArcButton variant="ghost" onClick={signOut}>
              Sign out
            </ArcButton>
          ) : null}
        </div>
      }
    >
      {!error.notFound
        ? error.message
        : !hosted
          ? `This Lux workspace has no ${kind} with this ID.`
          : accountEmail
            ? `You're signed in as ${accountEmail}, and this ${kind} isn't in that account.`
            : `This ${kind} isn't in the account you're signed in to.`}
    </ArcEmptyState>
  );
}

// Run, agent and finding pages show their placeholder until their chunk is ready.
function DetailPage({
  placeholder,
  children,
}: {
  placeholder: ReactNode;
  children: ReactNode;
}) {
  return (
    <DeferredContent placeholder={placeholder}>
      <DetailPartsReady>{children}</DetailPartsReady>
    </DeferredContent>
  );
}
function DetailPartsReady({ children }: { children: ReactNode }) {
  use(detailParts());
  return children;
}

const STATIC_TITLES: Partial<Record<Route["name"], string>> = {
  agents: "Agents",
  runs: "Runs",
  findings: "Findings",
  reviews: "Reviews",
  checks: "Reviews",
  usage: "Usage and billing",
  search: "Search",
};

/** A page's title while the page loads. It shows at once, unlike the rows. */
function BootTitle({ title, width }: { title?: string; width: number }) {
  const element = useRef<HTMLElement>(null);
  useHandover(element);
  return (
    <section className="page-top" ref={element}>
      <div>
        {title ? <h1>{title}</h1> : <Placeholder width={width} size="title" />}
      </div>
    </section>
  );
}

// Shown before the workspace loads. The frame around it is already real.
function WorkspaceBoot({
  route,
  slow,
  retry,
}: {
  route: Route;
  slow: boolean;
  retry: () => void;
}) {
  const title = STATIC_TITLES[route.name];
  return (
    <>
      {/* Findings and a finding have their titles in their own layout. */}
      {["findings", "finding", "search"].includes(route.name) ? null : (
        <BootTitle title={title} width={240} />
      )}
      {slow ? <SlowNotice retry={retry} /> : null}
      <RoutePlaceholder route={route} />
    </>
  );
}

function RoutePlaceholder({ route }: { route: Route }) {
  return route.name === "findings" ? (
    <FindingListPlaceholder label="Loading your workspace" />
  ) : route.name === "search" ? (
    <SearchPlaceholder />
  ) : route.name === "run" ? (
    <RunPlaceholder />
  ) : route.name === "finding" ? (
    <FindingPlaceholder />
  ) : route.name === "agent" ? (
    <AgentPlaceholder />
  ) : (
    <PlaceholderRows label="Loading your workspace" />
  );
}

// The search page's field, before its code is here to type in.
function SearchPlaceholder() {
  const params = new URLSearchParams(window.location.hash.split("?")[1]);
  const query = params.get("q")?.trim();
  const type =
    searchOptions.find(([key]) => key === params.get("type"))?.[0] ?? "all";
  const element = useRef<HTMLDivElement>(null);
  useHandover(element);
  return (
    <div className="finding-inbox search-page" ref={element}>
      <h1 className="sr-only">Search</h1>
      <div className="search-page-top" role="status" aria-label="Loading">
        <div className="arc-search">
          <SearchIcon />
          <span className="finding-list-area">
            {query || "Search this workspace"}
          </span>
        </div>
        <div className="search-page-filters" inert>
          <FilterTabs
            label="Show"
            variant="pills"
            value={type}
            options={searchOptions}
            onChange={() => {}}
          />
          <span className="frame-action" aria-hidden="true">
            <FilterIcon size={17} />
          </span>
        </div>
      </div>
      {query ? <FindingRowsPlaceholder label="Searching" /> : null}
    </div>
  );
}

function RunPlaceholder() {
  return (
    <Pending label="Loading run" className="run-placeholder">
      <Placeholder width="48%" />
      <div className="placeholder-tabs">
        <span>Findings</span>
        <span>Activity</span>
        <span>Details</span>
      </div>
      <div className="tab-panel">
        <Placeholder width="40%" size="heading" />
        <Placeholder width="64%" />
      </div>
    </Pending>
  );
}

function AgentPlaceholder() {
  return (
    <Pending label="Loading agent" className="placeholder-split agent">
      <div className="placeholder-card">
        <Placeholder width="30%" size="heading" />
        <Placeholder width="22%" />
        <Placeholder width="64%" size="heading" />
        <Placeholder width="48%" />
      </div>
      <div>
        <h2>Agent settings</h2>
        {["44%", "58%", "50%", "36%", "62%", "40%"].map((width, index) => (
          <div className="placeholder-setting" key={index}>
            <Placeholder width={72} />
            <Placeholder width={width} />
          </div>
        ))}
      </div>
    </Pending>
  );
}

type AgentOrganizationAction = "archive" | "restore" | "up" | "down" | "delete";

type AgentListItem = Agent & {
  canMoveUp?: boolean;
  canMoveDown?: boolean;
  latestRun?: RunSummary;
  projectName?: string;
  projectOrigin?: string;
  listGroup?: AgentListGroup;
  recentRuns?: RunOutcome[];
};
const agentGroupTitles: Record<AgentListGroup, string> = {
  findings: "Findings to review",
  unfinished: "Couldn't finish",
  active: "In progress",
  passing: "Passing",
  none: "No result yet",
};
// The latest run, its bug counts and the last ten outcomes, from the paged
// item or, in a local workspace, from the full run list. Drafted fixes don't
// test the site, so they're left out: see statusRun.
function agentRunFacts(agent: AgentListItem, state: State) {
  const runs = agent.recentRuns
    ? undefined
    : state.runs.filter((run) => run.agentId === agent.id && statusRun(run));
  const run = agent.latestRun || runs?.[0];
  const counts = newBugCounts(state.findings);
  const repeats = repeatBugCounts(state.findings);
  const withCount = (item: RunSummary) => ({
    ...item,
    newBugs: item.newBugs ?? counts.get(item.id) ?? 0,
    repeatBugs: item.repeatBugs ?? repeats.get(item.id) ?? 0,
  });
  const facts = run && withCount(run);
  const recent =
    agent.recentRuns ??
    runs!
      .slice(0, 10)
      .reverse()
      .map((item) => listRunOutcome(withCount(item)));
  return {
    run,
    newBugs: facts?.newBugs ?? 0,
    repeatBugs: facts?.repeatBugs ?? 0,
    recent,
    outcome: facts && listRunOutcome(facts),
    group: agent.listGroup ?? agentListGroup(agent, facts),
  };
}

function AgentGroupHeader({
  group,
  count,
  collapsed,
  toggle,
}: {
  group: AgentListGroup;
  count: number;
  collapsed: boolean;
  toggle: () => void;
}) {
  return (
    <div className="agent-group-header">
      <h3 className="agent-group-heading">
        <Button
          variant="ghost"
          className="agent-group-toggle"
          aria-expanded={!collapsed}
          aria-controls={`agent-group-${group}`}
          onClick={toggle}
        >
          {collapsed ? <NextIcon /> : <DownIcon />}
          <span>{agentGroupTitles[group]}</span>
          <span className="agent-group-count">
            <Readout value={count} />
          </span>
        </Button>
      </h3>
    </div>
  );
}

const outcomeNames: Record<RunOutcome, string> = {
  passed: "no findings",
  findings: "found bugs",
  failed: "didn't finish",
  stopped: "stopped",
  active: "in progress",
};
function RunHistoryMarks({ outcomes }: { outcomes: RunOutcome[] }) {
  if (!outcomes.length) return <span className="agent-run-marks" />;
  return (
    <span
      className="agent-run-marks"
      role="img"
      aria-label={`Last ${outcomes.length === 1 ? "run" : `${outcomes.length} runs`}, oldest first: ${outcomes
        .map((outcome) => outcomeNames[outcome])
        .join(", ")}`}
    >
      {Array.from({ length: 10 - outcomes.length }, (_, index) => (
        <i key={`empty-${index}`} />
      ))}
      {outcomes.map((outcome, index) => (
        <i key={index} data-outcome={outcome} />
      ))}
    </span>
  );
}

// The agents list beside an open agent on wide screens. It shares the search,
// filters, and paging of the Agents page.
// The agents list beside an open agent keeps the width people drag it to.
const agentListWidth = { min: 240, max: 480, initial: 300, step: 16 };
const agentListWidthKey = "lux-agent-list-width";
function clampAgentListWidth(width: number) {
  return Math.round(
    Math.min(agentListWidth.max, Math.max(agentListWidth.min, width)),
  );
}
function storedAgentListWidth() {
  const stored = Number(localStorage.getItem(agentListWidthKey));
  return stored ? clampAgentListWidth(stored) : agentListWidth.initial;
}

function AgentNavigator(
  props: Parameters<typeof WorkspaceView>[0] & {
    hide: () => void;
    selectedId: string;
  },
) {
  // Only rendered on wide screens after hydration, so storage is available.
  const [width, setWidth] = useState(storedAgentListWidth);
  const drag = useRef<{ x: number; width: number } | undefined>(undefined);
  const pane = useRef<HTMLDivElement>(null);
  // The page grid owns the column, so it reads the width from a variable.
  useLayoutEffect(() => {
    const page = pane.current?.parentElement;
    page?.style.setProperty("--agent-list-width", `${width}px`);
    return () => {
      page?.style.removeProperty("--agent-list-width");
    };
  }, [width]);
  const resize = (next: number) => {
    const value = clampAgentListWidth(next);
    setWidth(value);
    return value;
  };
  const save = (value: number) =>
    localStorage.setItem(agentListWidthKey, String(value));
  return (
    <div ref={pane} className="agent-navigator-pane">
      <AgentNavigatorList {...props} />
      <div
        className="agent-list-resizer"
        role="separator"
        tabIndex={0}
        aria-label="Resize agents list"
        aria-controls="agent-navigator"
        aria-orientation="vertical"
        aria-valuemin={agentListWidth.min}
        aria-valuemax={agentListWidth.max}
        aria-valuenow={width}
        data-dragging={drag.current ? "" : undefined}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          event.currentTarget.setPointerCapture(event.pointerId);
          event.currentTarget.dataset.dragging = "";
          drag.current = { x: event.clientX, width };
        }}
        onPointerMove={(event) => {
          if (!drag.current) return;
          resize(drag.current.width + event.clientX - drag.current.x);
        }}
        onLostPointerCapture={(event) => {
          delete event.currentTarget.dataset.dragging;
          drag.current = undefined;
          save(width);
        }}
        onDoubleClick={() => save(resize(agentListWidth.initial))}
        onKeyDown={(event) => {
          const next = {
            ArrowLeft: width - agentListWidth.step,
            ArrowRight: width + agentListWidth.step,
            Home: agentListWidth.min,
            End: agentListWidth.max,
          }[event.key];
          if (next === undefined) return;
          event.preventDefault();
          save(resize(next));
        }}
      />
    </div>
  );
}

function AgentNavigatorList(
  props: Parameters<typeof WorkspaceView>[0] & {
    hide: () => void;
    selectedId: string;
  },
) {
  return (
    <nav id="agent-navigator" className="agent-navigator" aria-label="Agents">
      <div className="agent-section-heading">
        <h2>Agents</h2>
        <Button variant="ghost" onClick={props.hide}>
          Hide list
        </Button>
      </div>
      <div className="search-field">
        <SearchIcon />
        <Input
          aria-label="Search agents"
          maxLength={200}
          type="search"
          value={props.search}
          onValueChange={props.setSearch}
          placeholder="Search agents"
        />
      </div>
      <AgentsView {...props} compact />
    </nav>
  );
}

function AgentsView({
  state,
  agentView,
  agentSort,
  search,
  clearSearch,
  projectFilter,
  runPage,
  setRunPage,
  openEditor,
  start,
  startProgress,
  request,
  act,
  confirmChoice,
  refreshSlot,
  compact = false,
  selectedId,
}: Parameters<typeof WorkspaceView>[0] & {
  // A narrow list beside an open agent: names and latest results only.
  compact?: boolean;
  selectedId?: string;
}) {
  const deployments = useAgentDeployments(
    request,
    Boolean(state.hosted && !compact),
    state.revision,
  );
  const [organizing, setOrganizing] = useState(false);
  // Groups the user opened or closed. On phones, groups that need nothing
  // start closed when another group needs attention.
  const [toggled, setToggled] = useState<Map<AgentListGroup, boolean>>(
    () => new Map(),
  );
  const [phone] = useState(
    () => window.matchMedia("(max-width: 640px)").matches,
  );
  if (!state.agents.length)
    return !allowed(state, "write") ? (
      <EmptyState title="No agents yet" />
    ) : null;
  const grouped = agentSort === "status";
  const sort = grouped ? "custom" : agentSort;
  const organize = async (agent: Agent, action: AgentOrganizationAction) => {
    if (organizing) return;
    if (
      action === "delete" &&
      !(await confirmChoice(
        "Delete agent?",
        `Delete ${agent.name}? Run history stays saved. Evidence follows your retention setting.`,
        "Delete agent",
        true,
      ))
    )
      return;
    setOrganizing(true);
    try {
      await act(async () => {
        if (action === "delete")
          await request(`/api/agents/${agent.id}`, "DELETE");
        else
          await request(
            `/api/agents/${agent.id}/organization`,
            "POST",
            action === "up" || action === "down"
              ? { action: "move", direction: action }
              : { action },
          );
      });
    } finally {
      setOrganizing(false);
    }
  };
  const customOrder = sortAgents(state.agents, "custom", "active");
  const row = (agent: AgentListItem) => (
    <AgentRow
      key={agent.id}
      agent={agent}
      state={state}
      openEditor={openEditor}
      start={start}
      startProgress={startProgress}
      projectName={agent.projectName}
      projectOrigin={agent.projectOrigin}
      organize={(action) => void organize(agent, action)}
      organizationBusy={organizing}
      deployed={state.hosted ? deployments?.has(agent.id) : false}
      grouped={grouped}
      compact={compact}
      selected={agent.id === selectedId}
      reorder={agentSort === "custom" && agentView === "active"}
      canMoveUp={
        state.bounded
          ? agent.canMoveUp !== false
          : agent.id !== customOrder[0]?.id
      }
      canMoveDown={
        state.bounded
          ? agent.canMoveDown !== false
          : agent.id !== customOrder.at(-1)?.id
      }
    />
  );
  // Items arrive in group order. Counts cover every matching agent.
  const list = (items: AgentListItem[], counts?: Record<string, number>) => {
    if (!grouped)
      return (
        <>
          {compact ? null : <AgentColumns />}
          <ul className="agent-list" aria-label="Agents">
            {items.map(row)}
          </ul>
        </>
      );
    const groups = agentListGroups
      .map((group) => ({
        group,
        items: items.filter(
          (agent) => agentRunFacts(agent, state).group === group,
        ),
      }))
      .filter((section) => section.items.length);
    const needsAttention = agentListGroups.some(
      (group) =>
        group !== "passing" &&
        group !== "none" &&
        (counts?.[group] ??
          groups.find((section) => section.group === group)?.items.length ??
          0) > 0,
    );
    return (
      <div className="agent-groups">
        {compact ? null : <AgentColumns />}
        {groups.map(({ group, items: members }) => {
          const closed =
            toggled.get(group) ??
            (phone &&
              needsAttention &&
              (group === "passing" || group === "none"));
          return (
            <section key={group} className="agent-group">
              <AgentGroupHeader
                group={group}
                count={counts?.[group] ?? members.length}
                collapsed={closed}
                toggle={() =>
                  setToggled((current) => new Map(current).set(group, !closed))
                }
              />
              <ul
                id={`agent-group-${group}`}
                className="agent-list"
                aria-label={agentGroupTitles[group]}
                hidden={closed}
              >
                {members.map(row)}
              </ul>
            </section>
          );
        })}
      </div>
    );
  };
  const noMatches = (
    <EmptyState
      title={
        search || projectFilter
          ? "No matching agents"
          : agentView === "archived"
            ? "No archived agents"
            : "No agents outside the archive"
      }
      action={
        search || projectFilter ? (
          <Button onClick={clearSearch}>Clear search</Button>
        ) : undefined
      }
    />
  );
  const sorted = sortAgents(state.agents, sort, agentView);
  const rank = (agent: AgentListItem) =>
    agentListGroups.indexOf(agentRunFacts(agent, state).group);
  const agents = (
    grouped ? sorted.sort((a, b) => rank(a) - rank(b)) : sorted
  ).filter(
    (agent) =>
      (!projectFilter || agent.projectId === projectFilter) &&
      `${agent.name} ${agent.task}`
        .toLowerCase()
        .includes(search.toLowerCase()),
  );
  const counts = grouped
    ? Object.fromEntries(
        agentListGroups.map((group) => [
          group,
          agents.filter((agent) => agentRunFacts(agent, state).group === group)
            .length,
        ]),
      )
    : undefined;
  const pages = Math.max(1, Math.ceil(agents.length / 50));
  const current = Math.min(runPage, pages);
  return (
    <>
      {state.bounded ? (
        <PagedHistory<AgentListItem>
          kind="agent"
          placeholder={<PlaceholderRows label="Loading agents" />}
          compactControls
          refreshTarget={compact ? null : refreshSlot}
          resetOnRevision
          revision={state.revision}
          request={request}
          query={agentsQuery(search, projectFilter, agentView, agentSort)}
          empty={noMatches}
        >
          {(items, page) => list(items, page.groupCounts)}
        </PagedHistory>
      ) : agents.length ? (
        <>
          {list(agents.slice((current - 1) * 50, current * 50), counts)}
          {pages > 1 ? (
            <Pagination
              page={current}
              perPage={50}
              totalCount={agents.length}
              setPage={setRunPage}
              controls="simple"
            />
          ) : null}
        </>
      ) : (
        noMatches
      )}
    </>
  );
}

const activeLabels: Record<string, string> = {
  queued: "Queued",
  running: "Running",
  verifying: "Checking results",
  pausing: "Pausing",
  paused: "Paused",
  stopping: "Stopping",
  cleaning: "Cleaning up",
};
// What the row says about the latest result, and the one next step it offers.
function agentRowSummary(agent: AgentListItem, state: State, grouped: boolean) {
  const { run, newBugs, repeatBugs, recent, outcome, group } = agentRunFacts(
    agent,
    state,
  );
  const when = run ? relativeDate(run.createdAt) : undefined;
  const regression = Boolean(run?.regressionResult);
  const scheduleError =
    group === "unfinished" && outcome !== "failed"
      ? agent.scheduleDisabledReason
      : undefined;
  const plannedStop =
    agent.scheduleDisabledReason &&
    plannedScheduleStop(agent.scheduleDisabledReason)
      ? agent.scheduleDisabledReason.replace(/\.$/, "")
      : undefined;
  type Action = "review" | "open" | "retry" | "edit" | "run" | undefined;
  let label: string;
  let tone: "findings" | "failed" | "active" | undefined;
  let action: Action;
  let detail = when;
  if (grouped && scheduleError) {
    label = "Schedule turned off";
    tone = "failed";
    detail = scheduleError.replace(/\.$/, "");
    action = "edit";
  } else if (grouped && agent.queuedStart) {
    label = admissionWait(agent.queuedStart);
    tone = "active";
    detail = undefined;
  } else if (!run || !outcome) {
    label = "Not run yet";
    action = "run";
  } else if (outcome === "findings") {
    label = regression
      ? "Regression failed"
      : newBugs
        ? plural(newBugs, "finding")
        : repeatedBugs(repeatBugs);
    tone = "findings";
    action = "review";
  } else if (outcome === "failed") {
    label = regression
      ? "Check couldn't finish"
      : run.state === "blocked"
        ? "Blocked"
        : "Run failed";
    tone = "failed";
    action = run.state === "failed" && !regression ? "retry" : "open";
  } else if (outcome === "active") {
    label = activeLabels[run.state] ?? "In progress";
    tone = "active";
    detail = `Started ${when}`;
    action = "open";
  } else if (outcome === "passed") {
    label = regression
      ? "Regression passed"
      : testsSite(run)
        ? "No findings"
        : "Completed";
  } else {
    label = "Stopped";
    action = "run";
  }
  // Admission and schedule problems change the next action, not the last result.
  if (!grouped && scheduleError) action = "edit";
  if (!grouped && agent.queuedStart) action = undefined;
  if (plannedStop && !scheduleError)
    detail = [detail, plannedStop].filter(Boolean).join(" · ");
  if (agent.archivedAt) {
    detail = ["Archived", detail].filter(Boolean).join(" · ");
    action = action === "review" || action === "open" ? action : undefined;
  }
  if ((action === "run" || action === "retry") && !allowed(state, "run"))
    action = action === "retry" ? "open" : undefined;
  if (action === "edit" && !allowed(state, "write")) action = undefined;
  if (!grouped && outcome === "active")
    return { run, recent, label: "—", tone: undefined, detail, action };
  if (!grouped && outcome === "failed" && run?.stopReason)
    label = run.stopReason;
  return { run, recent, label, tone, detail, action };
}

function AgentRow({
  projectName,
  projectOrigin,
  agent,
  state,
  openEditor,
  start,
  startProgress,
  organize,
  organizationBusy,
  reorder,
  canMoveUp,
  canMoveDown,
  deployed,
  grouped,
  compact,
  selected,
}: {
  compact?: boolean;
  selected?: boolean;
  deployed?: boolean;
  grouped: boolean;
  canMoveUp: boolean;
  canMoveDown: boolean;
  organize: (action: AgentOrganizationAction) => void;
  organizationBusy: boolean;
  reorder: boolean;
  projectName?: string;
  projectOrigin?: string;
  agent: AgentListItem;
  state: State;
  openEditor: (editor: EditorState) => void;
  start: (id: string, review?: boolean) => void;
  startProgress?: RunStartProgress;
}) {
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  useInertBackground(menu);
  const trigger = useRef<HTMLButtonElement>(null);
  const { run, recent, label, tone, detail, action } = agentRowSummary(
    agent,
    state,
    grouped || !!compact,
  );
  const active = run && !runFinished(run);
  const project = state.projects.find((item) => item.id === agent.projectId);
  const origin = projectOrigin || project?.origin;
  const site = origin
    ? (projectRepository({ origin }) ?? new URL(origin).hostname)
    : projectName || project?.name;
  const progressing = startProgress?.agentId === agent.id;
  const startLabel = action === "retry" ? "Retry" : "Run now";
  if (compact)
    return (
      <li className="agent-list-row agent-nav-row">
        <a
          href={`#agent/${agent.id}`}
          aria-current={selected ? "page" : undefined}
        >
          <span className="name">{agent.name}</span>
          <span className="agent-list-outcome" data-tone={tone}>
            {label}
          </span>
          {detail ? <span className="agent-list-detail">{detail}</span> : null}
        </a>
      </li>
    );
  return (
    <li className="agent-list-row">
      <div className="agent-list-copy">
        <Link
          className="row-link"
          data-agent-id={agent.id}
          href={`#agent/${agent.id}`}
        >
          <span className="name">{agent.name}</span>
        </Link>
      </div>
      <span className="agent-list-site">{site || "—"}</span>
      <AgentState
        agent={agent}
        run={run}
        lost={Boolean(project?.privateRepository?.lost)}
      />
      <span className="agent-trigger">{agentTrigger(agent, deployed)}</span>
      <div className="agent-list-result">
        <span className="agent-list-outcome" title={detail} data-tone={tone}>
          {label}
        </span>
        {grouped ? <RunHistoryMarks outcomes={recent} /> : null}
      </div>
      <span className="agent-next">{nextAgentRun(agent, deployed)}</span>
      <div className="agent-list-action">
        {progressing ||
        action === "run" ||
        action === "retry" ||
        (!grouped &&
          !action &&
          !active &&
          !agent.archivedAt &&
          !agent.queuedStart &&
          allowed(state, "run")) ? (
          <RunButton
            compact={!grouped}
            agentId={agent.id}
            progress={startProgress}
            disabled={Boolean(startProgress) && !progressing}
            onClick={() => start(agent.id)}
          >
            {startLabel}
          </RunButton>
        ) : action === "review" || action === "open" ? (
          <Button
            variant="secondary"
            aria-label={`${action === "review" ? "Review" : "Open run"} for ${agent.name}`}
            onClick={() => navigate(`run/${run!.id}`)}
          >
            {action === "review" ? "Review" : "Open run"}
          </Button>
        ) : action === "edit" ? (
          <Button
            variant="secondary"
            aria-label={`Edit ${agent.name}`}
            onClick={() => openEditor({ type: "agent", id: agent.id })}
          >
            Edit
          </Button>
        ) : null}
      </div>
      {allowed(state, "write") ? (
        <DropdownMenu
          onOpenChange={(open, details) => {
            if (!open && details.reason === "escape-key")
              requestAnimationFrame(() => trigger.current?.focus());
          }}
        >
          <ControlTooltip label="Agent actions" portal>
            <DropdownMenu.Trigger
              render={
                <Button
                  ref={trigger}
                  variant="ghost"
                  shape="square"
                  className="agent-actions-trigger"
                  aria-label={`Actions for ${agent.name}`}
                  disabled={organizationBusy}
                >
                  <MoreIcon />
                </Button>
              }
            />
          </ControlTooltip>
          <DropdownMenu.Content align="end" className="agent-actions-menu">
            <DropdownMenu.Group ref={setMenu}>
              {agent.archivedAt || agent.queuedStart ? null : active ? (
                <DropdownMenu.Item
                  aria-label="Open run"
                  onClick={() => navigate(`run/${run.id}`)}
                >
                  <OpenIcon />
                  <span>Open run</span>
                </DropdownMenu.Item>
              ) : (
                <DropdownMenu.Item
                  aria-label="Run now"
                  disabled={!allowed(state, "run") || Boolean(startProgress)}
                  onClick={() => start(agent.id)}
                >
                  <PlayIcon />
                  <span>Run now</span>
                </DropdownMenu.Item>
              )}
              <DropdownMenu.Item
                aria-label="Edit"
                onClick={() => openEditor({ type: "agent", id: agent.id })}
              >
                <EditIcon />
                <span>Edit</span>
              </DropdownMenu.Item>
              {reorder && !agent.archivedAt ? (
                <>
                  <DropdownMenu.Item
                    aria-label="Move up"
                    disabled={!canMoveUp}
                    onClick={() => organize("up")}
                  >
                    <MoveUpIcon />
                    <span>Move up</span>
                  </DropdownMenu.Item>
                  <DropdownMenu.Item
                    aria-label="Move down"
                    disabled={!canMoveDown}
                    onClick={() => organize("down")}
                  >
                    <MoveDownIcon />
                    <span>Move down</span>
                  </DropdownMenu.Item>
                </>
              ) : null}
              <DropdownMenu.Separator />
              <DropdownMenu.Item
                aria-label={agent.archivedAt ? "Restore" : "Archive"}
                disabled={Boolean(active)}
                onClick={() =>
                  organize(agent.archivedAt ? "restore" : "archive")
                }
              >
                {agent.archivedAt ? <RestoreIcon /> : <ArchiveIcon />}
                <span>
                  {agent.archivedAt
                    ? scheduleEnabled({ ...agent, archivedAt: undefined })
                      ? "Restore and resume schedule"
                      : "Restore"
                    : "Archive"}
                </span>
              </DropdownMenu.Item>
              <DropdownMenu.Item
                aria-label="Delete"
                disabled={Boolean(active)}
                onClick={() => organize("delete")}
              >
                <TrashIcon />
                <span>Delete</span>
              </DropdownMenu.Item>
            </DropdownMenu.Group>
          </DropdownMenu.Content>
        </DropdownMenu>
      ) : null}
    </li>
  );
}

const ASSERTION_FIELDS = {
  status: "Response status",
  body: "Response body",
  url: "URL",
  clipboard: "Clipboard",
};
const ASSERTION_OPERATORS = {
  equals: "Equals",
  contains: "Contains",
  not_contains: "Does not contain",
};
const assertionSentence = ({
  field,
  operator,
  value,
}: NonNullable<Run["fixCheck"]>["assertion"]) =>
  `${ASSERTION_FIELDS[field]} ${ASSERTION_OPERATORS[operator].toLowerCase()} ${value}`;

function allowed(state: State, permission: string) {
  return state.permissions?.includes(permission) ?? true;
}

function AgentView({
  restartNotice,
  runTab: tab,
  setRunTab: selectTab,
  id,
  state,
  openProviderKeys,
  openEditor,
  start,
  request,
  act,
  confirmChoice,
  startProgress,
  openDeploymentConnection,
  editorOpen,
  openProjectFixSettings,
  openRunningApp,
  buyCredits,
  fixesRevision,
}: Parameters<typeof WorkspaceView>[0] & { id: string }) {
  const [latest, setLatest] = useState<Run>();
  const deployments = useAgentDeployments(
    request,
    !!state.hosted,
    state.revision,
  );
  const overview = tab === "overview";
  const [refreshRuns, setRefreshRuns] = useState<HTMLElement | null>(null);
  const agent = state.agents.find((item) => item.id === id);
  if (!agent)
    return (
      <Waiting retry={() => window.location.reload()}>
        <AgentPlaceholder />
      </Waiting>
    );
  const runs = state.runs.filter((run) => run.agentId === id);
  const canEdit = allowed(state, "write");
  const canRun = allowed(state, "run");
  const settingsDisabled =
    Boolean(startProgress || agent.queuedStart) ||
    runs.some((run) => !runFinished(run));
  const project = state.projects.find((item) => item.id === agent.projectId);
  const repository = project && projectRepository(project);
  const target = repository ?? project?.origin;
  const isPrivate = !!project?.privateRepository;
  const accessLost = project?.privateRepository?.lost;
  const deployed = state.hosted ? deployments?.has(id) : false;
  const live =
    latest && !runFinished(latest) && statusRun(latest) ? latest : undefined;
  const command =
    live &&
    !live.budgetPause &&
    (live.state === "paused" && !live.sessionCreating && !live.uncertainWrite
      ? "resume"
      : !live.budgetCents &&
          ["queued", "running", "verifying"].includes(live.state)
        ? "pause"
        : undefined);
  const control = () =>
    void act(async () => {
      if (!live || !command) return;
      if (command === "resume") {
        const current = await request<Detail>(`/api/runs/${live.id}`);
        if (
          current.run.state !== "paused" ||
          current.run.budgetPause ||
          current.run.uncertainWrite ||
          current.run.sessionCreating ||
          current.resources.some((r) => r.state === "failed") ||
          (current.worker && current.worker.state !== "active")
        ) {
          navigate(`run/${live.id}`);
          return;
        }
      }
      await request(`/api/runs/${live.id}/control`, "POST", { command });
    });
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
    <div className="agent-detail-view">
      <div className="agent-detail-top">
        <div>
          <div className="agent-heading">
            <h1>{agent.name}</h1>
            <AgentState
              agent={agent}
              lost={Boolean(accessLost)}
              run={latest ?? runs.find(statusRun)}
            />
          </div>
          {restartNotice}
          <div className="run-metadata">
            {target && !agent.name.startsWith(target) ? (
              <span className="agent-target">{target}</span>
            ) : null}
            <span>{agentTrigger(agent, deployed)}</span>
            {!accessLost && scheduleEnabled(agent) && agent.nextRunAt ? (
              <span>Next run {nextAgentRun(agent)}</span>
            ) : null}
          </div>
          {agent.task.trim() !== agent.name &&
          writtenTask(agent.task, project) ? (
            <p className="agent-assignment">{agent.task}</p>
          ) : null}
        </div>
        {canEdit || canRun ? (
          <div className="agent-primary-controls">
            {canRun && command ? (
              <Button variant="secondary" onClick={control}>
                {command === "pause" ? "Pause" : "Resume"}
              </Button>
            ) : null}
            {canEdit && !(agent.regression || agent.nativeRegression) ? (
              <IconLabelButton
                icon={<EditIcon />}
                label="Edit"
                tooltip="Edit agent settings"
                aria-label="Edit agent settings"
                onClick={() => openEditor({ type: "agent", id })}
              />
            ) : null}
            {canRun &&
            state.hosted &&
            (state.billingKeys?.filter(
              (key) => key.provider === modelProvider(agent.model),
            ).length || 0) > 1 ? (
              <Button
                variant="secondary"
                disabled={
                  editorOpen ||
                  settingsDisabled ||
                  Boolean(live) ||
                  Boolean(agent.archivedAt || accessLost)
                }
                onClick={() => start(id, true)}
              >
                Run with another key
              </Button>
            ) : null}
            {canRun ? (
              <RunButton
                agentId={id}
                disabled={
                  editorOpen ||
                  Boolean(
                    agent.archivedAt || accessLost || live || agent.queuedStart,
                  )
                }
                progress={startProgress}
                onClick={() => start(id)}
              />
            ) : null}
          </div>
        ) : null}
      </div>
      {agent.archivedAt ? (
        <Banner
          className="agent-detail-banner"
          title="This agent is archived"
          action={
            canEdit ? (
              <Button
                variant="secondary"
                onClick={() =>
                  void act(() =>
                    request(`/api/agents/${id}/organization`, "POST", {
                      action: "restore",
                    }),
                  )
                }
              >
                {scheduleEnabled({ ...agent, archivedAt: undefined })
                  ? "Restore and resume schedule"
                  : "Restore"}
              </Button>
            ) : undefined
          }
        />
      ) : null}
      {agent.queuedStart ? (
        <Banner
          id="queued-start"
          className="agent-detail-banner"
          title={admissionWait(agent.queuedStart)}
          description={admissionDescription(agent.queuedStart)}
          action={
            canRun ? (
              <Button
                variant="secondary"
                onClick={() =>
                  void act(() =>
                    request(`/api/agents/${id}/queued-start`, "DELETE"),
                  )
                }
              >
                Cancel
              </Button>
            ) : undefined
          }
        />
      ) : agent.queuedStartError ? (
        <Banner
          className="agent-detail-banner"
          variant="alert"
          title={agent.queuedStartError}
        />
      ) : null}
      {accessLost ? (
        <Banner
          id="repository-access-lost"
          className="agent-detail-banner"
          variant="alert"
          title={accessLost}
          action={
            allowed(state, "credentials") ? (
              <Button
                variant="secondary"
                icon={<ServiceLogo service="github" />}
                onClick={() => connectGithub()}
              >
                Connect GitHub
              </Button>
            ) : undefined
          }
        />
      ) : agent.scheduleDisabledReason ? (
        <Banner
          className="agent-detail-banner"
          variant="alert"
          title={`Schedule disabled: ${agent.scheduleDisabledReason}`}
        />
      ) : null}
      <div className="agent-tabs">
        <Tabs
          variant="underline"
          tabs={[
            { value: "overview", label: "Overview" },
            { value: "findings", label: "Findings" },
            { value: "runs", label: "Runs" },
            { value: "settings", label: "Settings" },
          ]}
          value={tab}
          onValueChange={selectTab}
        />
      </div>
      <div className="agent-detail-grid" data-tab={tab}>
        <div className="agent-results-column">
          <div hidden={!overview && tab !== "findings"}>
            <AgentLatestResult
              onResult={setLatest}
              showAll={overview ? () => selectTab("findings") : undefined}
              canRun={canRun}
              key={id}
              agentId={id}
              request={request}
              revision={state.revision}
              latestRunId={
                state.bounded
                  ? undefined
                  : (runs.find(testsSite) ?? runs[0])?.id || null
              }
              findings={state.findings}
              runs={state.runs}
            />
          </div>
          {overview || tab === "runs" ? (
            state.bounded ? (
              <section className="agent-run-history" aria-label="Runs">
                <div className="agent-section-heading">
                  <h2>{overview ? "Recent runs" : "Runs"}</h2>
                  <div className="actions">
                    {overview ? (
                      <Button variant="ghost" onClick={() => selectTab("runs")}>
                        View all
                      </Button>
                    ) : null}
                    <span className="toolbar-refresh" ref={setRefreshRuns} />
                  </div>
                </div>
                <PagedHistory<RunSummary>
                  kind="run"
                  compactControls
                  refreshTarget={refreshRuns}
                  empty={<p className="hint">No runs yet.</p>}
                  revision={state.revision}
                  request={request}
                  query={{ agentId: id }}
                >
                  {(items) => <AgentRunTable runs={items} state={state} />}
                </PagedHistory>
              </section>
            ) : runs.length ? (
              <section className="agent-run-history" aria-label="Runs">
                <div className="agent-section-heading">
                  <h2>{overview ? "Recent runs" : "Runs"}</h2>
                  {overview ? (
                    <Button variant="ghost" onClick={() => selectTab("runs")}>
                      View all
                    </Button>
                  ) : null}
                </div>
                <AgentRunTable
                  runs={overview ? runs.slice(0, 3) : runs}
                  state={state}
                />
              </section>
            ) : tab === "runs" ? (
              <p>No runs yet.</p>
            ) : null
          ) : null}
        </div>
        <aside
          className="agent-configuration"
          hidden={!overview && tab !== "settings"}
        >
          <section aria-labelledby="agent-settings-heading">
            <div className="agent-section-heading">
              <h2 id="agent-settings-heading">Configuration</h2>
              {canEdit ? (
                <Button
                  variant="ghost"
                  onClick={() => openEditor({ type: "agent", id })}
                >
                  Edit
                </Button>
              ) : null}
            </div>
            <SettingsList label="This agent">
              {repository ? (
                <SettingsRow label="Repository" value={repository} />
              ) : null}
              <SettingsRow
                label="Cost limit"
                value={`$${(agent.maxCostCents / 100).toFixed(2)}`}
              />
              {repository ? (
                <SettingsRow label="Branch" value={agent.branch || "Default"} />
              ) : null}
              {repository && !isPrivate ? (
                <SettingsRow
                  label="Running app"
                  value={
                    runningApps(state.projects, repository)
                      .map((item) => targetName(item.origin))
                      .join(", ") || "None"
                  }
                  onClick={
                    canEdit ? () => openRunningApp(repository) : undefined
                  }
                />
              ) : repository ? null : (
                <SettingsRow label="Role" value={agent.role} />
              )}
              {!canEdit ? (
                <SettingsRow
                  label="Verification time limit"
                  value={
                    agent.verificationMaxMinutes
                      ? runDuration(agent.verificationMaxMinutes)
                      : "Default"
                  }
                />
              ) : null}
              <SettingsRow
                label="Stops at"
                value={
                  agent.regression || agent.nativeRegression
                    ? "Saved expectation"
                    : agent.maxFindings === 1
                      ? "First reproduced bug"
                      : `Up to ${agent.maxFindings} findings`
                }
              />
              {agent.mode !== "vanilla" ? (
                <SettingsRow
                  label="Time limit"
                  value={runDuration(agent.maxMinutes)}
                />
              ) : null}
              <SettingsRow
                label="Model"
                value={MODELS[runModel(agent.model)].name}
              />
              <SettingsRow
                label="Billing"
                value={
                  state.billingKeys?.find(
                    (key) =>
                      key.provider === modelProvider(agent.model) &&
                      (agent.providerKeyId
                        ? key.id === agent.providerKeyId
                        : key.isDefault),
                  )?.name ||
                  agent.providerKeyId ||
                  "Provider default"
                }
              />
              <SettingsRow
                label="Runs in"
                value={EXECUTIONS[agent.execution || "openai_hosted"]}
              />
            </SettingsList>
            {canEdit && (agent.regression || agent.nativeRegression) ? (
              <Button
                variant="secondary"
                onClick={() => openEditor({ type: "agent", id })}
              >
                Edit test settings
              </Button>
            ) : null}
            {agent.mode !== "vanilla" ||
            agent.regression ||
            agent.nativeRegression ||
            agent.expectations?.length ? (
              <Disclosure
                className="agent-scope-details"
                label="Assignment details"
              >
                {agent.mode === "vanilla" ? null : isDefaultScope(
                    agent.rules,
                  ) ? (
                  <p>Any request on this site</p>
                ) : (
                  agent.rules.map((rule, index) => (
                    <p key={`${rule.path}-${index}`}>
                      <code className="scope">
                        {rule.methods.join(", ")} {rule.path}
                      </code>
                      <br />
                      <span>{`Purpose: ${scopePurposeLabels[rule.purpose]} · Write effect: ${scopeEffectLabels[rule.effect]}`}</span>
                    </p>
                  ))
                )}
                {agent.nativeRegression ? (
                  <>
                    <h3>Saved expectation</h3>
                    <p>{agent.nativeRegression.expected}</p>
                    <p>{agent.nativeRegression.steps}</p>
                    <Link href={findingHref(agent.nativeRegression.findingId)}>
                      Original finding
                    </Link>
                  </>
                ) : null}
                {agent.regression ? (
                  <>
                    <h3>Saved assertion</h3>
                    <pre>
                      {JSON.stringify(agent.regression.assertion, null, 2)}
                    </pre>
                    <p>{agent.regression.steps.length} saved actions</p>
                    <Link href={findingHref(agent.regression.findingId)}>
                      Original finding
                    </Link>
                  </>
                ) : null}
                <ContractGoals expectations={agent.expectations} />
              </Disclosure>
            ) : null}
            {canEdit ? (
              <VerificationTimeDefault
                key={agent.id}
                agentId={agent.id}
                request={request}
              />
            ) : null}
          </section>
          <section aria-labelledby="agent-schedule-heading">
            <h2 id="agent-schedule-heading">When it runs</h2>
            <SettingsList label="When it runs">
              <SettingsRow
                label="Schedule"
                value={accessLost ? "Off" : scheduleText(agent)}
                onClick={
                  canEdit
                    ? () =>
                        state.hosted && !agent.archivedAt
                          ? navigate(
                              scopeRoute("triggers", agent.projectId, id),
                            )
                          : openEditor({ type: "agent", id })
                    : undefined
                }
              />
              {state.hosted ? (
                <SettingsRow
                  label="After deployment"
                  value={
                    deployments ? (deployments.get(id) ?? "Off") : undefined
                  }
                  onClick={
                    canEdit ? () => openDeploymentConnection(id) : undefined
                  }
                />
              ) : null}
            </SettingsList>
            {scheduleEnabled(agent) &&
            agent.schedulePaymentMethod === "prepaid" &&
            agent.lastScheduleSkipReason === scheduleCreditsShort ? (
              <ScheduleCredits
                buy={allowed(state, "billing") ? buyCredits : undefined}
              />
            ) : null}
            {scheduleEnabled(agent) &&
            agent.schedulePaymentMethod !== "prepaid" &&
            (agent.lastScheduleSkipReason === scheduleKeyRequired ||
              agent.lastScheduleSkipReason === scheduleKeyRefused) ? (
              <ScheduleKey
                state={state}
                model={agent.model}
                selected={agent.providerKeyId}
                open={openProviderKeys}
                skipped={agent.lastScheduleSkipReason}
                agentUpdatedAt={agent.updatedAt}
              />
            ) : null}
          </section>
          <section aria-labelledby="agent-bug-heading">
            <h2 id="agent-bug-heading">After it finds a bug</h2>
            <SettingsList label="After it finds a bug">
              <VerificationSettings
                readOnly={!canEdit}
                projectId={agent.projectId}
                request={request}
              />
              {isPrivate ? null : (
                <DeferredContent
                  placeholder={
                    <AutomaticFixesPlaceholder readOnly={!canEdit} />
                  }
                >
                  <Repairs
                    revision={fixesRevision}
                    projectId={agent.projectId}
                    request={request}
                    readOnly={!canEdit}
                    configure={() =>
                      state.hosted
                        ? navigate(
                            scopeRoute("automatic-fixes", agent.projectId),
                          )
                        : openProjectFixSettings(agent.projectId)
                    }
                  />
                </DeferredContent>
              )}
            </SettingsList>
            <p className="settings-list-note">
              {project
                ? `Applies to every agent on ${target}.`
                : "Applies to every agent in this project."}
            </p>
          </section>
          {canEdit ? (
            <SettingsList label="Agent actions">
              {!(agent.regression || agent.nativeRegression) ? (
                <SettingsRow
                  icon={<CopyIcon />}
                  label="Copy agent"
                  onClick={() => openEditor({ type: "agent", id, copy: true })}
                />
              ) : null}
              <SettingsRow
                icon={<TrashIcon />}
                tone="danger"
                label="Delete agent"
                onClick={() => void remove()}
              />
            </SettingsList>
          ) : null}
        </aside>
      </div>
    </div>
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
          <Disclosure label="View source text">
            <span className="contract-source">{item.source.excerpt}</span>
          </Disclosure>
          {item.response?.content.some(
            (entry) => entry.schema !== undefined,
          ) ? (
            <Disclosure label="View response schema">
              <pre className="contract-schema">
                {JSON.stringify(item.response.content, null, 2)}
              </pre>
            </Disclosure>
          ) : null}
        </div>
      ))}
    </>
  );
}

const every = (count: number, unit: string) =>
  count === 1 ? `every ${unit}` : `every ${count} ${unit}s`;

// How often an agent runs, in words: "every day on weekdays, 09:00–17:00 UTC".
function scheduleFrequency(agent: Agent) {
  if (agent.cronExpression) {
    const simple = describeCron(agent.cronExpression);
    if (simple)
      return simple === "Every hour"
        ? "every hour"
        : `${simple.replace(/^E/, "e")} ${zoneLabel(agent.scheduleTimeZone)}`;
    return `on cron ${agent.cronExpression} (${agent.scheduleTimeZone})`;
  }
  const minutes = agent.intervalMinutes;
  const interval =
    minutes % 10080 === 0
      ? every(minutes / 10080, "week")
      : minutes % 1440 === 0
        ? every(minutes / 1440, "day")
        : minutes % 60 === 0
          ? every(minutes / 60, "hour")
          : every(minutes, "minute");
  const days = (agent.scheduleWindow?.days ?? [0, 1, 2, 3, 4, 5, 6]).toSorted(
    (a, b) => a - b,
  );
  const daysText =
    days.length === 7
      ? ""
      : days.join() === "1,2,3,4,5"
        ? " on weekdays"
        : days.join() === "0,6"
          ? " on weekends"
          : ` on ${days.map((day) => weekDays[day]).join(", ")}`;
  const start = agent.scheduleWindow?.start ?? "00:00";
  const end = agent.scheduleWindow?.end ?? "24:00";
  const window =
    start === "00:00" && end === "24:00" ? "" : `, ${start}–${end} UTC`;
  return `${interval}${daysText}${window}`;
}

function agentTrigger(agent: Agent, deployed?: boolean) {
  const trigger =
    agent.intervalMinutes || agent.cronExpression
      ? sentence(scheduleFrequency(agent))
      : "";
  return (
    [trigger, deployed ? "On deployment" : ""].filter(Boolean).join(" · ") ||
    (deployed === undefined ? "—" : "Manual")
  );
}
const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

// The settings view adds how much of the schedule's allowance is used.
function scheduleText(agent: Agent) {
  if (!agent.intervalMinutes && !agent.cronExpression)
    return agent.scheduleDisabledReason ?? "Manual";
  const total = scheduledRunLimit(agent);
  return [
    sentence(scheduleFrequency(agent)),
    `${agent.scheduledRuns ?? 0} of ${agent.scheduleWindow.maxRunsPerMonth} runs this month`,
    total ? `${agent.scheduledRunsTotal ?? 0} of ${total} in total` : "",
    agent.skippedScheduledRuns ? `${agent.skippedScheduledRuns} skipped` : "",
    agent.scheduleEndAt
      ? `ends ${date(new Date(agent.scheduleEndAt).toISOString())}`
      : "",
    agent.maxScheduledMinutes
      ? `${agent.scheduledReservedMinutes ?? 0} of ${agent.maxScheduledMinutes} reserved minutes`
      : "",
    agent.maxScheduledCostCents
      ? `$${((agent.scheduledCostCapacityCents ?? 0) / 100).toFixed(2)} of $${(agent.maxScheduledCostCents / 100).toFixed(2)} cost capacity`
      : "",
    agent.lastScheduleSkipReason &&
    agent.lastScheduleSkipReason !== scheduleKeyRequired &&
    agent.lastScheduleSkipReason !== scheduleKeyRefused &&
    agent.lastScheduleSkipReason !== scheduleCreditsShort
      ? `last skipped: ${agent.lastScheduleSkipReason}`
      : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

// No runs: a search or project filter matched nothing, or nothing has run yet.
function RunsEmpty(props: Parameters<typeof WorkspaceView>[0]) {
  if (props.search || props.projectFilter)
    return <EmptyState title="No matching runs" />;
  if (!allowed(props.state, "run")) return <EmptyState title="No runs yet" />;
  if (!props.state.agents.length)
    return (
      <EmptyState title="No runs yet">
        Start an investigation to see its results here.
      </EmptyState>
    );
  return (
    <EmptyState
      title="No runs yet"
      action={
        <Button variant="secondary" onClick={() => navigate("agents")}>
          Open agents
        </Button>
      }
    >
      Run an agent to see its results here.
    </EmptyState>
  );
}

function DeploymentRow({
  agentId,
  request,
  revision,
  open,
}: {
  agentId: string;
  request: RequestFn;
  revision?: string;
  open?: () => void;
}) {
  const deployments = useAgentDeployments(request, true, revision);
  return (
    <SettingsRow
      label="After deployment"
      value={deployments ? (deployments.get(agentId) ?? "Off") : undefined}
      onClick={open}
    />
  );
}

const stateLabel = (state: string) =>
  state.charAt(0).toUpperCase() + state.slice(1);

function RunFilters({
  value,
  change,
}: {
  value: RunHistoryFilters;
  change: (value: RunHistoryFilters) => void;
}) {
  const [draft, setDraft] = useState<RunHistoryFilters>();
  const count = Object.values(runBounds(value)).filter(Boolean).length;
  const close = () => setDraft(undefined);
  const select = (
    label: string,
    key: "runType" | "runState" | "runResult",
    items: readonly string[],
  ) => (
    <ArcSelect
      label={label}
      value={draft?.[key] || ""}
      items={{
        "": "Any",
        ...Object.fromEntries(items.map((item) => [item, stateLabel(item)])),
      }}
      onValueChange={(v) => setDraft({ ...draft, [key]: v || undefined })}
    />
  );
  return (
    <>
      <Button
        variant="secondary"
        className="run-filter"
        icon={<FilterIcon />}
        onClick={() => setDraft(value)}
      >
        Filter{count ? ` (${count})` : ""}
      </Button>
      {draft ? (
        <Dialog.Root
          open
          onOpenChange={(open) => {
            if (!open) close();
          }}
        >
          <DialogFrame
            id="run-filters"
            title="Filter runs"
            onClose={close}
            footer={
              <>
                <Button
                  variant="secondary"
                  onClick={() => {
                    change({});
                    close();
                  }}
                >
                  Clear filters
                </Button>
                <Button
                  disabled={Boolean(
                    draft.startedFrom &&
                    draft.startedBefore &&
                    draft.startedFrom > draft.startedBefore,
                  )}
                  onClick={() => {
                    change(draft);
                    close();
                  }}
                >
                  Apply
                </Button>
              </>
            }
          >
            <div className="finding-inbox-fields">
              {select("Type", "runType", historyTypes)}
              {select("Status", "runState", historyStates)}
              {select("Outcome", "runResult", historyResults)}
              <ArcInput
                label="From"
                type="date"
                value={draft.startedFrom || ""}
                max={draft.startedBefore || "9999-12-31"}
                onValueChange={(v) =>
                  setDraft({ ...draft, startedFrom: v || undefined })
                }
              />
              <ArcInput
                label="Through"
                type="date"
                value={draft.startedBefore || ""}
                min={draft.startedFrom}
                max="9999-12-31"
                onValueChange={(v) =>
                  setDraft({ ...draft, startedBefore: v || undefined })
                }
              />
            </div>
          </DialogFrame>
        </Dialog.Root>
      ) : null}
    </>
  );
}

// The lists that the Agents and Runs pages ask for. A read made before either
// page opens asks for the same ones.
function agentsQuery(
  search: string,
  projectFilter: string,
  agentView: AgentStatus,
  agentSort: AgentListOrder,
) {
  const grouped = agentSort === "status";
  return {
    search,
    projectId: projectFilter || undefined,
    agentStatus: agentView,
    agentSort: grouped ? "custom" : agentSort,
    agentGroup: grouped ? "status" : undefined,
  };
}
function runsQuery(
  search: string,
  projectFilter: string,
  runFilters: RunHistoryFilters,
) {
  return {
    search,
    projectId: projectFilter || undefined,
    ...runBounds(runFilters),
  };
}

// The first inputs that show someone is using the page.
const FIRST_INPUTS = [
  "pointermove",
  "pointerdown",
  "keydown",
  "touchstart",
  "wheel",
] as const;

// How many of the newest runs, and of the first agents in the list, are read
// before anyone opens one.
const EARLY_RUNS = 5;
const EARLY_AGENTS = 5;

/**
 * Reads what the Agents and Runs pages show first, the newest runs and the
 * first agents, so the first visit to any of them does not wait for the server. It starts once
 * someone uses the page and the browser has nothing else to do: never on a
 * hidden or untouched tab, never before the first page has loaded, and never
 * for a list or a run that is already kept.
 */
function EarlyPages({
  state,
  route,
  request,
  search,
  projectFilter,
  agentView,
  agentSort,
  runFilters,
}: Pick<
  Parameters<typeof WorkspaceView>[0],
  | "state"
  | "route"
  | "request"
  | "search"
  | "projectFilter"
  | "agentView"
  | "agentSort"
  | "runFilters"
>) {
  const readList = useEarlyHistory(request, state.revision);
  // As the lists would be asked for now, whenever the read starts.
  const read = useRef<() => Promise<unknown>>(undefined);
  read.current = async () => {
    // The code of a run's, agent's or finding's page, for the first of them.
    void Promise.resolve(detailParts()).catch(() => undefined);
    void loadRepairs().catch(() => undefined);
    void loadLinear().catch(() => undefined);
    void loadTabs().catch(() => undefined);
    // Smaller workspaces hold both lists already.
    const [runs, agents] = state.bounded
      ? await Promise.all([
          readList<RunSummary>(
            "run",
            runsQuery(search, projectFilter, runFilters),
          ).then((page) => page.items),
          state.agents.length
            ? readList<AgentListItem>(
                "agent",
                agentsQuery(search, projectFilter, agentView, agentSort),
              ).then((page) => page.items)
            : [],
        ])
      : [state.runs, sortAgents(state.agents, "custom", "active")];
    const pages = keptPagesOf(request);
    const store = pages.reading();
    const keep = async (key: string, path = key) => {
      if (pages.get(key)) return;
      const value = await request(path);
      // A page that read it meanwhile has the newer answer.
      if (!pages.get(key)) store(key, value);
    };
    const first = agents.slice(0, EARLY_AGENTS);
    // One page that cannot be read does not stop the others.
    await Promise.allSettled([
      // The run on screen is read by its own page.
      ...runs
        .slice(0, EARLY_RUNS)
        .filter((run) => !(route.name === "run" && route.id === run.id))
        .map((run) => keep(runPath(run.id))),
      // What an agent's page shows under its name: its latest result, its
      // recent runs, and its project's fixes and verification.
      ...first.map(async (agent) => {
        if (pages.get(agentLatestKey(agent.id))) return;
        const id = latestResultRun(
          state.bounded
            ? (await readList<RunSummary>("run", { agentId: agent.id })).items
            : state.runs.filter((run) => run.agentId === agent.id),
        );
        if (id) await keep(agentLatestKey(agent.id), runResultsPath(id));
      }),
      ...[...new Set(first.map((agent) => agent.projectId))].flatMap((id) => [
        keep(repairsPath(id)),
        keep(verificationPath(id)),
      ]),
    ]);
  };
  const wanted = state.role !== "billing";
  useEffect(() => {
    if (!wanted) return;
    let waiting: number | undefined;
    const start = () => {
      if (document.visibilityState !== "visible" || waiting !== undefined)
        return;
      stop();
      waiting = window.setTimeout(
        () =>
          (window.requestIdleCallback ?? window.setTimeout)(
            () => void read.current?.().catch(() => undefined),
          ),
        // After what the first input itself asked for.
        50,
      );
    };
    const stop = () => {
      for (const name of FIRST_INPUTS)
        removeEventListener(name, start, { capture: true });
    };
    for (const name of FIRST_INPUTS)
      addEventListener(name, start, { passive: true, capture: true });
    return () => {
      stop();
      window.clearTimeout(waiting);
    };
  }, [wanted, request]);
  return null;
}

function runName(run: RunSummary, titles: Map<string, string>) {
  const finding = run.repairFindingId ?? run.fixCheck?.findingId;
  return run.findingTitle || (finding && titles.get(finding)) || run.agentName;
}

function RunsView(props: Parameters<typeof WorkspaceView>[0]) {
  const filters = runBounds(props.runFilters);
  const counts = useMemo(
    () => newBugCounts(props.state.findings),
    [props.state.findings],
  );
  const repeats = useMemo(
    () => repeatBugCounts(props.state.findings),
    [props.state.findings],
  );
  const empty = Object.values(filters).some(Boolean) ? (
    <EmptyState title="No matching runs" />
  ) : (
    <RunsEmpty {...props} />
  );
  if (props.state.bounded)
    return (
      <>
        <PagedHistory<RunSummary>
          kind="run"
          placeholder={<PlaceholderRows label="Loading runs" />}
          compactControls
          refreshTarget={props.refreshSlot}
          revision={props.state.revision}
          request={props.request}
          query={runsQuery(props.search, props.projectFilter, props.runFilters)}
          empty={empty}
        >
          {(runs) => <RunList runs={runs} state={props.state} />}
        </PagedHistory>
      </>
    );
  const titles = findingTitles(props.state.findings).byId;
  const runs = props.state.runs.filter(
    (run) =>
      (!props.projectFilter || run.projectId === props.projectFilter) &&
      matchesRunHistory(
        {
          ...run,
          newBugs: run.newBugs ?? counts.get(run.id) ?? 0,
          repeatBugs: run.repeatBugs ?? repeats.get(run.id) ?? 0,
        },
        filters,
      ) &&
      `${run.agentName} ${run.id} ${run.state} ${run.stopReason ?? ""} ${runName(run, titles)}`
        .toLowerCase()
        .includes(props.search.toLowerCase()),
  );
  return (
    <>
      {runs.length ? (
        <RunList
          runs={runs}
          state={props.state}
          page={props.runPage}
          setPage={props.setRunPage}
        />
      ) : (
        empty
      )}
    </>
  );
}

// One line per run, under the day it started.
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
  const counts = useMemo(() => newBugCounts(state.findings), [state.findings]);
  const repeats = useMemo(
    () => repeatBugCounts(state.findings),
    [state.findings],
  );
  const titles = useMemo(() => findingTitles(state.findings), [state.findings]);
  const [now, setNow] = useState(() => Date.now());
  const current = Math.min(page, Math.max(1, Math.ceil(runs.length / 50)));
  const shown = runs.slice((current - 1) * 50, current * 50);
  const live = shown.some((run) => !run.completedAt && !terminalRun(run.state));
  useEffect(() => {
    if (!live) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [live]);
  const projects = useMemo(
    () => new Map(state.projects.map((project) => [project.id, project.name])),
    [state.projects],
  );
  const days: { label: string; runs: RunSummary[] }[] = [];
  for (const run of shown) {
    const label = dayLabel(run.createdAt);
    if (days.at(-1)?.label === label) days.at(-1)!.runs.push(run);
    else days.push({ label, runs: [run] });
  }
  return (
    <>
      <div className="run-days">
        <div className="run-head">
          <span>Run</span>
          <span>Project</span>
          <span>Type</span>
          <span>Status</span>
          <span>Outcome</span>
          <span>Duration</span>
          <span>
            Started <MoveDownIcon size={12} />
          </span>
        </div>
        {days.map((day) => (
          <section key={day.label} aria-label={day.label}>
            <h3 className="run-day">{day.label}</h3>
            <div className="run-list">
              {day.runs.map((run) => {
                const facts = {
                  ...run,
                  newBugs: run.newBugs ?? counts.get(run.id) ?? 0,
                  repeatBugs: run.repeatBugs ?? repeats.get(run.id) ?? 0,
                };
                const type = historyType(run);
                const result = historyResult(facts);
                const name = runName(run, titles.byId);
                const pull = run.repairResult;
                const bugs = facts.newBugs + facts.repeatBugs;
                const failed =
                  run.state === "failed" || run.state === "blocked";
                const Icon =
                  run.state === "completed"
                    ? CheckIcon
                    : failed
                      ? CloseIcon
                      : HistoryIcon;
                return (
                  <div
                    className="run-row"
                    key={run.id}
                    data-state={run.state}
                    data-outcome={result}
                  >
                    <Link
                      className="run-agent"
                      href={`#run/${run.id}`}
                      title={name}
                    >
                      {name}
                    </Link>
                    <span
                      className="run-project"
                      title={projects.get(run.projectId) ?? run.projectName}
                    >
                      {projects.get(run.projectId) ?? run.projectName ?? "—"}
                    </span>
                    <span className="run-type">{type}</span>
                    <span className="run-status">
                      <Icon size={17} aria-hidden="true" />
                      {stateLabel(run.state)}
                    </span>
                    <span className="run-result">
                      {result === "PR opened" && pull ? (
                        <>
                          {/^https:\/\//i.test(pull.url) ? (
                            <Link href={pull.url}>PR #{pull.number}</Link>
                          ) : (
                            `PR #${pull.number}`
                          )}{" "}
                          opened
                        </>
                      ) : result === "Bugs found" ? (
                        `${plural(bugs, "bug")} found`
                      ) : (
                        result ||
                        (failed || run.state === "stopped"
                          ? run.stopReason
                          : null) ||
                        "—"
                      )}
                    </span>
                    <span className="run-duration">
                      {run.completedAt ? (
                        elapsedRun(run, now)
                      ) : (
                        <Readout value={now} text={elapsedRun(run, now)} />
                      )}
                    </span>
                    <time dateTime={run.createdAt}>
                      {timeOfDay(run.createdAt)}
                    </time>
                  </div>
                );
              })}
            </div>
          </section>
        ))}
      </div>
      {setPage && runs.length > 50 ? (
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

// What one run of an agent did, in a few words, and which bug it was about.
function runResult(
  run: RunSummary,
  titles: FindingTitles,
  findings: FindingSummary[],
) {
  const done = terminalRun(run.state);
  const title = (id: string) => titles.byId.get(id) ?? "";
  if (run.repairFindingId) {
    const pull = run.repairResult?.number;
    return {
      headline: pull
        ? "Drafted a fix"
        : done
          ? "No fix drafted"
          : "Drafting a fix",
      detail: [pull ? `PR #${pull}` : "", title(run.repairFindingId)]
        .filter(Boolean)
        .join(" for "),
    };
  }
  if (run.fixCheck)
    return {
      headline:
        run.fixResult?.status === "fixed"
          ? "Fix worked"
          : run.fixResult?.status === "still_failing"
            ? "Bug still happens"
            : done
              ? "Checked a fix"
              : "Checking a fix",
      detail: title(run.fixCheck.findingId),
    };
  if (run.regressionResult)
    return { headline: `Regression ${run.regressionResult}`, detail: "" };
  const found = titles.byRun.get(run.id) ?? [];
  const count = run.newBugs ?? found.length;
  if (count)
    return {
      headline: count === 1 ? "Found a new bug" : `Found ${count} new bugs`,
      detail: found.length
        ? `${found[0]}${found.length > 1 ? ` and ${found.length - 1} more` : ""}`
        : "",
    };
  const repeat = findings.find(
    (finding) => finding.runId === run.id && finding.status === "duplicate",
  );
  if (repeat)
    return {
      headline: "Bug happened again",
      detail: title(repeat.duplicateOf ?? repeat.id) || repeat.title,
    };
  if (!done) return { headline: "Looking for bugs", detail: "" };
  if (run.state === "completed")
    return { headline: "No bugs found", detail: "" };
  return { headline: "Run did not finish", detail: run.stopReason ?? "" };
}

// An agent's runs: what each did, when it started, how long it took and how
// it ended. Phones fold the date, length and status under the result.
function AgentRunTable({ runs, state }: { runs: RunSummary[]; state: State }) {
  const titles = useMemo(() => findingTitles(state.findings), [state.findings]);
  return (
    <table className="agent-run-table">
      <thead>
        <tr>
          <th scope="col">Result</th>
          <th scope="col">Started</th>
          <th scope="col">Duration</th>
          <th scope="col">Status</th>
        </tr>
      </thead>
      <tbody>
        {runs.map((run) => {
          const result = runResult(run, titles, state.findings);
          const length = runLength(run);
          const status = (
            <StatusBadge value={run.regressionResult || run.state} />
          );
          return (
            <tr key={run.id}>
              <td>
                <Link className="agent-run-result" href={`#run/${run.id}`}>
                  {result.headline}
                </Link>
                {result.detail ? (
                  <span className="agent-run-detail">{result.detail}</span>
                ) : null}
                <span className="agent-run-compact">
                  {[date(run.createdAt), length].filter(Boolean).join(", ")}
                </span>
                <span className="agent-run-compact">{status}</span>
              </td>
              <td>{date(run.createdAt)}</td>
              <td>{length ?? ""}</td>
              <td>{status}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function plural(count: number, noun: string) {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

type FindingTitles = {
  byId: Map<string, string>;
  // Titles of each run's new bugs.
  byRun: Map<string, string[]>;
  // Titles of the known bugs each run hit again.
  repeatsByRun: Map<string, string[]>;
};

function findingTitles(findings: FindingSummary[]): FindingTitles {
  const byId = new Map<string, string>();
  const byRun = new Map<string, string[]>();
  const repeatsByRun = new Map<string, string[]>();
  for (const finding of findings) byId.set(finding.id, finding.title);
  for (const finding of findings) {
    const titles = finding.newBug
      ? byRun
      : repeatBugFinding(finding)
        ? repeatsByRun
        : undefined;
    titles?.set(finding.runId, [
      ...(titles.get(finding.runId) ?? []),
      (finding.duplicateOf && byId.get(finding.duplicateOf)) || finding.title,
    ]);
  }
  return { byId, byRun, repeatsByRun };
}
const repeatedBugs = (count: number) =>
  count === 1 ? "Bug happened again" : `${count} bugs happened again`;
const titleList = (titles: string[]) =>
  `${titles[0]}${titles.length > 1 ? ` · ${titles.length - 1} more` : ""}`;

// What a run did, beside its agent. Fix checks and drafted fixes say which
// bug they were for; test runs name the bugs they found. Other runs say how
// they ended.
function runOutcome(
  run: RunSummary & { newBugs: number; repeatBugs: number },
  titles: FindingTitles,
  outcome: RunOutcome,
) {
  const quoted = (id: string) => {
    const title = titles.byId.get(id);
    return title ? ` for “${title}”` : "";
  };
  if (run.repairFindingId)
    return `Draft fix${quoted(run.repairFindingId)}${run.repairResult?.number ? ` · PR #${run.repairResult.number}` : ""}`;
  if (run.fixCheck)
    return `Fix check${quoted(run.fixCheck.findingId)}${
      run.fixResult?.status === "fixed"
        ? " · Passed"
        : run.fixResult?.status === "still_failing"
          ? " · Bug still happens"
          : ""
    }`;
  const found = titles.byRun.get(run.id) ?? [];
  if (found.length) return titleList(found);
  const repeated = titles.repeatsByRun.get(run.id) ?? [];
  if (repeated.length) return titleList(repeated);
  const regression = Boolean(run.regressionResult);
  if (outcome === "active") return activeLabels[run.state] ?? "In progress";
  if (outcome === "passed")
    return regression
      ? "Regression passed"
      : testsSite(run)
        ? "No findings"
        : "Completed";
  // The page holds only recent findings, so an older run can lack its titles.
  if (outcome === "findings")
    return regression
      ? "Regression failed"
      : run.newBugs
        ? plural(run.newBugs, "finding")
        : repeatedBugs(run.repeatBugs);
  if (run.stopReason) return run.stopReason;
  if (outcome === "stopped") return "Stopped";
  return regression
    ? "Check couldn't finish"
    : run.state === "blocked"
      ? "Blocked"
      : "Run failed";
}

function runLength(run: RunSummary) {
  if (!run.completedAt) return undefined;
  const minutes = Math.round(
    (Date.parse(run.completedAt) - Date.parse(run.createdAt)) / 60_000,
  );
  return minutes < 1 ? "Under 1 minute" : runDuration(minutes);
}

function FindingsView({
  beside,
  changes,
  ...props
}: Parameters<typeof WorkspaceView>[0] &
  Pick<ComponentProps<typeof FindingInbox>, "beside" | "changes">) {
  return (
    <FindingInbox
      restartNotice={
        props.route.name === "findings" ? props.restartNotice : null
      }
      beside={beside}
      changes={changes}
      request={props.request}
      openWorkspace={props.workspaceOwner}
      search={props.search}
      setSearch={props.setSearch}
      projectId={props.projectFilter}
      setProjectId={props.setProjectFilter}
      empty={
        !allowed(props.state, "write") ||
        props.state.agents.length ||
        props.state.runs.some((run) => !terminalRun(run.state)) ? (
          <BugFeedEmpty {...props} />
        ) : (
          <FirstInvestigation
            restarting={!!props.restartNotice}
            request={props.request}
            open={props.newInvestigation}
            canConnect={allowed(props.state, "credentials")}
          />
        )
      }
      hasFindings={props.state.findings.length > 0}
      companyName={props.companyName}
      changed={props.findingChanged}
      readOnly={!allowed(props.state, "write")}
    />
  );
}

function SearchView(props: Parameters<typeof WorkspaceView>[0]) {
  const titles = useMemo(
    () => findingTitles(props.state.findings),
    [props.state.findings],
  );
  return (
    <SearchPage
      key={props.state.csrf}
      unreadMarks={props.state.permissions?.includes("write") ?? true}
      request={props.request}
      owner={props.workspaceOwner}
      describeRun={(run) => {
        const facts = {
          ...run,
          newBugs: run.newBugs ?? 0,
          repeatBugs: run.repeatBugs ?? 0,
        };
        const outcome = listRunOutcome(facts);
        return { outcome, text: runOutcome(facts, titles, outcome) };
      }}
    />
  );
}

function BugFeedEmpty({
  state,
  newInvestigation,
  start,
  startProgress,
}: Parameters<typeof WorkspaceView>[0]) {
  const latest = state.runs[0];
  const active = state.runs.find((run) => !terminalRun(run.state));
  const agent =
    state.agents.find((item) => item.id === latest?.agentId) || state.agents[0];
  const project = state.projects.find((item) => item.id === active?.projectId);
  const ready = state.projects.find((item) => item.id === agent?.projectId);
  const failed = latest && ["failed", "blocked"].includes(latest.state);
  const activeTitles: Record<Run["state"], string> = {
    queued: `Waiting to investigate ${project?.name || active?.agentName}…`,
    running: `Investigating ${project?.name || active?.agentName}…`,
    verifying: "Verifying a possible bug…",
    pausing: "Pausing the run…",
    paused: "Run paused.",
    stopping: "Stopping the run…",
    cleaning: "Cleaning up after the run…",
    blocked: "The run needs your attention.",
    completed: "No bugs found in the last run.",
    stopped: "No bugs found yet.",
    failed: "The last run could not finish.",
  };
  const title =
    !active && !failed && (!latest || !agent) && !allowed(state, "run")
      ? "No bugs found yet."
      : active
        ? activeTitles[active.state]
        : !agent
          ? "Find your first bug."
          : !latest
            ? `Ready to investigate ${ready ? targetName(ready.origin) : agent.name}.`
            : failed
              ? "The last run could not finish."
              : latest.state === "completed"
                ? "No bugs found in the last run."
                : "No bugs found yet.";
  return (
    <div data-bug-feed-empty>
      <ArcEmptyState
        icon={<BugIcon size={20} />}
        title={title}
        action={
          active || failed ? (
            <ArcButton
              variant="primary"
              onClick={() => navigate(`run/${(active || latest)!.id}`)}
            >
              View run
            </ArcButton>
          ) : !allowed(state, "run") ? null : agent ? (
            <RunButton
              agentId={agent.id}
              progress={startProgress}
              onClick={() => start(agent.id)}
            >
              {latest ? "Run again" : "Run now"}
            </RunButton>
          ) : (
            <ArcButton
              id="start-testing"
              variant="primary"
              {...early(loadInvestigation)}
              onClick={() => newInvestigation()}
            >
              New investigation
            </ArcButton>
          )
        }
      />
    </div>
  );
}

function queueActivityLabel(
  event: FindingQueueDetail["activity"][number],
  workflow: FindingQueueDetail["workflow"],
  members: Record<string, string>,
) {
  const value = event.toValue == null ? "" : String(event.toValue);
  switch (event.kind) {
    case "state":
      return `Moved to ${workflow.find((item) => item.key === value)?.name || value}`;
    case "priority":
      return `Priority set to ${value.charAt(0).toUpperCase()}${value.slice(1)}`;
    case "assignee":
    case "assigneeId":
      return value ? `Assigned to ${members[value] || value}` : "Unassigned";
    case "snoozedUntil":
      return value ? `Snoozed until ${date(value)}` : "Snooze ended";
    case "note":
      return value ? "Note updated" : "Note removed";
    case "fix_requested":
      return "Marked fixed";
    case "fix_request_canceled":
      return "Mark fixed undone";
    case "tags": {
      const tags = Array.isArray(event.toValue) ? event.toValue : [];
      return tags.length ? `Tags set to ${tags.join(", ")}` : "Tags removed";
    }
    default:
      return "Queue updated";
  }
}

function FindingView({
  restartNotice,
  id,
  queueFinding,
  state,
  act,
  request,
  refresh,
  notify,
  resumeLinearFindingId,
  clearResumeLinearFinding,
  openProjectFixSettings,
  fixesRevision,
  findingChanged,
  findingRead,
}: Parameters<typeof WorkspaceView>[0] & {
  id: string;
  queueFinding: FindingQueueDetail;
}) {
  const {
    finding,
    activity,
    workflow,
    workspaceOwner,
    canVerify,
    fixStatus,
    fixWait,
  } = queueFinding;
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    // Someone who went on while this loaded, to a menu or another row, keeps
    // their place: taking the focus would close the menu.
    const held = document.activeElement;
    if (
      held?.closest(
        ':is([role="menu"], [role="dialog"]):not([data-closed]), [aria-haspopup][aria-expanded="true"]',
      ) ||
      (held?.closest(".finding-list-pane") &&
        !held.closest(".finding-list-row[data-selected]"))
    )
      return;
    title.current?.focus({ preventScroll: true });
  }, []);
  // What changes here can change how many findings are open.
  const changed = async () => {
    await refresh(true);
    findingChanged?.();
  };
  // The server refuses changes from roles that may only read, so none is offered.
  const readOnly = !allowed(state, "write");
  useEffect(() => {
    if (readOnly) return;
    void request(`/api/findings/${id}/read`, "PUT", {}).then(
      () => findingRead?.(id),
      (cause) =>
        notify(
          cause instanceof Error
            ? cause.message
            : "Could not save read status.",
        ),
    );
  }, [id, request, notify, readOnly, findingRead]);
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
    | { state: "ready"; detail: RunResults }
    | { state: "failed"; message: string }
  >(() => {
    const detail = keptPagesOf(request).get<RunResults>(
      runResultsPath(finding.runId),
    );
    return detail ? { state: "ready", detail } : { state: "loading" };
  });
  const runDetail =
    evidenceState.state === "ready" ? evidenceState.detail : undefined;
  const [snoozeOpen, setSnoozeOpen] = useState(false);
  const [githubIssueOpen, setGithubIssueOpen] = useState(false);
  const [jiraOpen, setJiraOpen] = useState(false);
  const editNote = useRef<HTMLButtonElement>(null);
  const [noteOpen, setNoteOpen] = useState<"add" | "edit">();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [verifyOpen, setVerifyOpen] = useState(false);
  const actionsTrigger = useRef<HTMLButtonElement>(null);
  const linearActions = useRef<LinearActions>(null);
  // Which Linear steps the menu can offer: none until it is connected.
  const [routed, setRouted] = useState(false);
  const [linearReady, setLinearReady] = useState(false);
  useEffect(() => {
    let current = true;
    const path = runResultsPath(finding.runId);
    // What was read before stays on screen while it is read again.
    if (evidenceAttempt || !keptPagesOf(request).get(path))
      setEvidenceState({ state: "loading" });
    const keep = keptPagesOf(request).reading();
    void request<RunResults>(path)
      .then((detail) => {
        if (!current) return;
        keep(path, detail);
        setEvidenceState({ state: "ready", detail });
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
    void readFindingTeam(request, workspaceOwner)
      .then((team) => setMembers(team.members))
      .catch(() => setMembers([]));
  }, [request, workspaceOwner]);
  const update = async (body: unknown) => {
    setError("");
    try {
      await request(`/api/findings/${id}/queue`, "PUT", body);
      await changed();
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
  const surfaceUrl = webUrl(
    finding.surface,
    state.projects.find((project) => project.id === finding.projectId)?.origin,
  );
  const canSnooze =
    workflow.find((item) => item.key === (finding.queueState || "triage"))
      ?.category === "open";
  const notABugState = workflow.find(isNotABugState);
  const canMarkNotABug =
    canSnooze &&
    !!notABugState &&
    !finding.duplicateOf &&
    ["confirmed", "suspected"].includes(finding.status);
  const transitionTarget = transition
    ? workflow.find((item) => item.key === transition.state)
    : undefined;
  const transitionNotABug =
    !!transitionTarget && isNotABugState(transitionTarget);
  // A closed suspected finding offers no new work.
  const canSendToTracker =
    !routed &&
    !finding.duplicateOf &&
    (finding.status === "confirmed" ||
      (finding.status === "suspected" && canSnooze));
  const canEdit = !readOnly;
  const current = workflow.find(
    (item) => item.key === (finding.queueState || "triage"),
  );
  const displayedState = findingState(finding, workflow);
  const verifyingMerge =
    !!finding.fixRequest?.mergedRevision && fixStatus?.state === "checking";
  const focusActions = () =>
    requestAnimationFrame(() => actionsTrigger.current?.focus());
  // A settled check can be followed by another fix attempt.
  const canMarkFixed =
    canEdit &&
    canVerify &&
    canSnooze &&
    !finding.duplicateOf &&
    // The next preview check tests this finding again.
    !finding.pullRequest &&
    ["confirmed", "suspected"].includes(finding.status) &&
    (!fixStatus ||
      fixStatus.state === "still_broken" ||
      fixStatus.state === "check_failed");
  const [markingFixed, setMarkingFixed] = useState(false);
  const markFixed = async () => {
    setMarkingFixed(true);
    setError("");
    try {
      await request(`/api/findings/${id}/fix-request`, "POST", {});
      await changed();
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not mark it fixed.",
      );
    } finally {
      setMarkingFixed(false);
    }
  };
  const linear = ["confirmed", "suspected", "duplicate"].includes(
    finding.status,
  ) ? (
    <DeferredContent
      placeholder={
        <Pending inline label="Loading Linear">
          <PlaceholderButton width={108} />
        </Pending>
      }
    >
      <LinearFindingAction
        key={finding.id}
        finding={finding}
        request={request}
        readOnly={readOnly}
        ref={linearActions}
        primary={canEdit && canSnooze}
        onReady={setLinearReady}
        onRouted={setRouted}
        resume={resumeLinearFindingId === id}
        onResumeHandled={clearResumeLinearFinding}
      />
    </DeferredContent>
  ) : null;
  const saved = runDetail?.evidence ?? [];
  const screenshot = findingEvidenceItem(finding, saved);
  const hasScreenshot = !!(
    screenshot?.observation.hasScreenshot || screenshot?.observation.screenshot
  );
  return (
    <article className="finding-page finding-queue-detail">
      <div className="queue-detail-card">
        <div className="finding-heading">
          <h1 ref={title} tabIndex={-1} data-finding-title>
            {finding.title}
          </h1>
          <div className="finding-facts">
            {/* A bug fixed on its pull request has no open severity to show. */}
            {finding.pullRequest && finding.closeReason ? null : (
              <>
                <SeverityMark level={finding.severity} />
                <span className="finding-status">
                  <FindingStateMark state={displayedState} />
                  {verifyingMerge
                    ? "Verifying fix"
                    : displayedState?.name || finding.queueState || "Triage"}
                </span>
                <FindingCheck finding={finding} />
                <FindingResolutionBadge finding={finding} />
              </>
            )}
          </div>
        </div>
        {restartNotice ? (
          <section className="workspace-management">{restartNotice}</section>
        ) : null}
        <FindingOutcome finding={finding} />
        {/* Said only where it holds: an open bug found on a pull request. */}
        {finding.pullRequest && canSnooze && !finding.closeReason ? (
          <p className="finding-recheck">
            <RecheckIcon />
            <span>
              Lux checks this again on the next commit to{" "}
              <a
                href={finding.pullRequest.url}
                target="_blank"
                rel="noopener noreferrer"
              >
                pull request #{finding.pullRequest.number}
              </a>
              .
            </span>
          </p>
        ) : null}
        {fixStatus ? (
          <FindingFixStatus
            findingId={finding.id}
            status={fixStatus}
            wait={fixWait}
            deploys={queueFinding.fixDeploys}
            unavailable={finding.fixRequest?.checkUnavailable}
            deployed={!!finding.fixRequest?.deploymentId}
            merged={!!finding.fixRequest?.mergedRevision}
            request={request}
            refresh={changed}
            readOnly={
              !canVerify ||
              readOnly ||
              (!!state.permissions && !state.permissions.includes("run"))
            }
          />
        ) : null}
        {finding.pullRequest ? (
          <DeferredContent placeholder={null}>
            <FindingReplay finding={finding} request={request} />
          </DeferredContent>
        ) : null}
        {isFindingSnoozed(finding) ? (
          <p className="finding-snooze-until">
            Snoozed until {date(finding.snoozedUntil!)}.
          </p>
        ) : null}
        {finding.notABugReason ? (
          <p className="finding-decision">Not a bug: {finding.notABugReason}</p>
        ) : null}
        {finding.note ? (
          <section className="finding-note" aria-label="Team note">
            <div>
              <h3>Note</h3>
              {canEdit ? (
                <ArcButton
                  variant="ghost"
                  size="sm"
                  ref={editNote}
                  onClick={() => setNoteOpen("edit")}
                >
                  Edit note
                </ArcButton>
              ) : null}
            </div>
            <p>{finding.note}</p>
          </section>
        ) : null}
        {finding.closeReason ? (
          <p className="queue-close-reason">{finding.closeReason}</p>
        ) : null}
        {finding.sourceCode ? (
          <FindingSource finding={finding} request={request} />
        ) : (
          <section className="finding-screenshot" aria-label="Screenshot">
            <h3>Screenshot</h3>
            {evidenceState.state === "loading" ? (
              <Pending label="Loading screenshot">
                <ScreenshotPlaceholder />
              </Pending>
            ) : evidenceState.state === "failed" ? (
              <div className="finding-retry" role="alert">
                <p>{evidenceState.message}</p>
                <ArcButton
                  size="sm"
                  onClick={() => setEvidenceAttempt((value) => value + 1)}
                >
                  Retry evidence
                </ArcButton>
              </div>
            ) : runDetail?.evidenceExpired ? (
              <p className="hint">Evidence expired.</p>
            ) : hasScreenshot ? (
              <FindingEvidence finding={finding} evidence={saved} />
            ) : (
              <p className="hint">No screenshot was saved.</p>
            )}
          </section>
        )}
        <section className="finding-evidence-section" aria-label="Evidence">
          <h3>Evidence</h3>
          {runDetail?.evidenceExpired ? (
            <p className="hint">Evidence expired.</p>
          ) : (
            <FindingLog key={finding.id} finding={finding} request={request} />
          )}
          <p className="finding-found">
            Found in{" "}
            <a href={`#run/${finding.runId}`}>
              {finding.pullRequest
                ? `the test of pull request #${finding.pullRequest.number}`
                : runDetail
                  ? `a run of ${runDetail.run.snapshot.agent.name}`
                  : "this run"}
            </a>
            ,{" "}
            <time dateTime={finding.createdAt} title={date(finding.createdAt)}>
              {findingAge(finding.createdAt)} ago
            </time>
            {(finding.occurrenceCount || 1) > 1
              ? `. Seen ${finding.occurrenceCount} times`
              : null}
            . <a href={runLogHref(finding.runId, finding.id)}>Open full logs</a>
          </p>
        </section>
        <FindingSolution
          finding={finding}
          fix={
            canVerify &&
            !finding.pullRequest &&
            // Lux writes no fixes for a private repository yet.
            !finding.sourceCode?.some(({ text }) => text === undefined) &&
            ["confirmed", "suspected"].includes(finding.status) ? (
              <DeferredContent placeholder={<FixPanelPlaceholder />}>
                <Repairs
                  key={workspaceOwner + "/" + finding.id}
                  revision={fixesRevision}
                  configure={
                    !state.permissions || state.permissions.includes("admin")
                      ? () => openProjectFixSettings(finding.projectId)
                      : undefined
                  }
                  readOnly={readOnly}
                  projectId={finding.projectId}
                  findingId={finding.id}
                  request={request}
                  onChange={() => void changed()}
                />
              </DeferredContent>
            ) : null
          }
        />
        {runDetail && canEdit ? (
          <FindingAttachments
            key={finding.id}
            finding={finding}
            evidence={runDetail.evidence}
            request={request}
            refresh={changed}
          />
        ) : null}
        {githubIssueOpen ? (
          <DeferredContent
            title="GitHub issue"
            close={() => setGithubIssueOpen(false)}
          >
            <FindingGithubIssueDialog
              key={finding.id}
              id={finding.id}
              request={request}
              close={() => {
                setGithubIssueOpen(false);
                requestAnimationFrame(() => actionsTrigger.current?.focus());
              }}
            />
          </DeferredContent>
        ) : null}
        {noteOpen ? (
          <DeferredContent
            title={finding.note ? "Edit note" : "Add note"}
            close={() => setNoteOpen(undefined)}
          >
            <FindingNoteDialog
              id={finding.id}
              note={finding.note}
              request={request}
              saved={changed}
              close={() => {
                setNoteOpen(undefined);
                requestAnimationFrame(() => {
                  const opener = noteOpen === "edit" && editNote.current;
                  (opener || actionsTrigger.current)?.focus();
                });
              }}
            />
          </DeferredContent>
        ) : null}
        {jiraOpen ? (
          <DeferredContent title="Jira issue" close={() => setJiraOpen(false)}>
            <JiraFindingDialog
              id={finding.id}
              request={request}
              close={() => {
                setJiraOpen(false);
                focusActions();
              }}
            />
          </DeferredContent>
        ) : null}
        {verifyOpen ? (
          <VerifyFindingDialog
            findingId={finding.id}
            request={request}
            close={() => {
              setVerifyOpen(false);
              focusActions();
            }}
          />
        ) : null}
        {detailsOpen ? (
          <FindingDetails
            finding={finding}
            members={memberItems}
            update={canEdit ? update : undefined}
            error={error}
            close={() => {
              setDetailsOpen(false);
              focusActions();
            }}
          />
        ) : null}
        {snoozeOpen ? (
          <DeferredContent
            title="Snooze finding"
            close={() => setSnoozeOpen(false)}
          >
            <FindingSnoozeDialog
              finding={finding}
              request={request}
              saved={changed}
              close={() => {
                setSnoozeOpen(false);
                requestAnimationFrame(() => actionsTrigger.current?.focus());
              }}
            />
          </DeferredContent>
        ) : null}

        <FindingActivity
          key={"activity:" + finding.id}
          activity={activity.filter(
            ({ kind }) => kind !== "issue_request_cleared",
          )}
          label={(event) => queueActivityLabel(event, workflow, memberItems)}
        />
        <FindingHistoryPanel
          key={`${finding.id}:${finding.duplicateOf || ""}`}
          finding={finding}
          state={{ ...state, findings: queueFinding.groupingFindings }}
          request={request}
          act={act}
          refresh={changed}
          queueMode
          readOnly={readOnly}
          workspaceOwner={queueFinding.workspaceOwner}
        />
        <footer className="finding-actions-bar">
          {error ? (
            <p className="error-text" role="alert">
              {error}
            </p>
          ) : null}
          <div className="finding-actions">
            {linear}
            {canEdit ? (
              <ArcSelect
                aria-label="State"
                className="finding-state-select"
                icon={<FindingStateMark state={current} />}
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
            ) : null}
            <Menu>
              <ControlTooltip label="More actions" portal placement="below">
                <Menu.Trigger
                  render={
                    <ArcButton
                      variant="ghost"
                      shape="square"
                      className="finding-more-trigger"
                      icon={<MoreIcon size={18} />}
                      aria-label="More actions"
                      ref={actionsTrigger}
                      disabled={markingFixed}
                    />
                  }
                />
              </ControlTooltip>
              <Menu.Content align="start" side="top" className="finding-menu">
                {canMarkFixed ? (
                  <Menu.Item
                    icon={<CheckIcon />}
                    onClick={() => void markFixed()}
                  >
                    Mark fixed
                  </Menu.Item>
                ) : null}
                <Menu.Item
                  icon={<UserPlusIcon />}
                  onClick={() => setDetailsOpen(true)}
                >
                  Priority, assignee and tags
                </Menu.Item>
                {canEdit && !finding.note ? (
                  <Menu.Item
                    icon={<EditIcon />}
                    onClick={() => setNoteOpen("add")}
                  >
                    Add note
                  </Menu.Item>
                ) : null}
                {canEdit && canSnooze ? (
                  <Menu.Item
                    icon={<HistoryIcon />}
                    onClick={() => setSnoozeOpen(true)}
                  >
                    Snooze finding
                  </Menu.Item>
                ) : null}
                {canEdit && canMarkNotABug ? (
                  <Menu.Item
                    icon={<CloseIcon />}
                    onClick={() => {
                      setError("");
                      setTransition({
                        state: notABugState.key,
                        reason: "",
                        phase: "editing",
                      });
                    }}
                  >
                    Not a bug
                  </Menu.Item>
                ) : null}
                <Menu.Separator />
                <Menu.Item
                  icon={<LinkIcon />}
                  onClick={() =>
                    void navigator.clipboard
                      .writeText(
                        new URL(
                          sharedFindingPath(
                            location.pathname,
                            location.hash,
                            finding.id,
                          ),
                          location.origin,
                        ).href,
                      )
                      .then(
                        () => notify("Link copied."),
                        () => notify("Could not copy the link."),
                      )
                  }
                >
                  Copy link
                </Menu.Item>
                {surfaceUrl ? (
                  <Menu.Item
                    icon={<OpenIcon />}
                    onClick={() =>
                      void navigator.clipboard.writeText(surfaceUrl.href).then(
                        () => notify("Page address copied."),
                        () => notify("Could not copy the page address."),
                      )
                    }
                  >
                    Copy page address
                  </Menu.Item>
                ) : null}
                <Menu.Item
                  icon={<CopyIcon />}
                  onClick={() => void copyFindingReport(finding, notify)}
                >
                  Copy report
                </Menu.Item>
                <Menu.Item
                  icon={<DownloadIcon />}
                  render={
                    <a
                      href={workspaceApi(`/api/findings/${finding.id}/report`)}
                    />
                  }
                >
                  Download report
                </Menu.Item>
                {canEdit && (canSendToTracker || linearReady) ? (
                  <Menu.Separator />
                ) : null}
                {canEdit && linearReady ? (
                  <>
                    <Menu.Item
                      icon={<ServiceLogo service="linear" />}
                      onClick={() => linearActions.current?.open("create")}
                    >
                      Choose a Linear team
                    </Menu.Item>
                    <Menu.Item
                      icon={<ServiceLogo service="linear" />}
                      onClick={() => linearActions.current?.open("link")}
                    >
                      Link a Linear issue
                    </Menu.Item>
                  </>
                ) : null}
                {canEdit && canSendToTracker ? (
                  <>
                    <Menu.Item
                      icon={<ServiceLogo service="github" />}
                      onClick={() => setGithubIssueOpen(true)}
                    >
                      GitHub issue
                    </Menu.Item>
                    <Menu.Item
                      icon={<ServiceLogo service="jira" />}
                      onClick={() => setJiraOpen(true)}
                    >
                      Jira issue
                    </Menu.Item>
                  </>
                ) : null}
                {canEdit &&
                canVerify &&
                (finding.status === "confirmed" ||
                  // A closed suspected finding needs no verification.
                  (finding.status === "suspected" && canSnooze)) ? (
                  <FindingChecks
                    finding={finding}
                    state={state}
                    request={request}
                    act={act}
                    verify={() => setVerifyOpen(true)}
                  />
                ) : null}
              </Menu.Content>
            </Menu>
          </div>
        </footer>
      </div>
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
            title={
              transitionNotABug
                ? "Not a bug"
                : `Move to ${workflow.find((item) => item.key === transition.state)?.name || transition.state}`
            }
            description={
              transitionNotABug
                ? "Lux agents will treat this behavior as expected and stop reporting it."
                : undefined
            }
            onClose={() => {
              if (transition.phase === "editing") setTransition(undefined);
            }}
            footer={
              <>
                <ArcButton
                  variant="secondary"
                  disabled={transition.phase === "saving"}
                  onClick={() => setTransition(undefined)}
                >
                  Cancel
                </ArcButton>
                <ArcButton
                  variant="primary"
                  type="submit"
                  form="finding-transition-form"
                  disabled={
                    transition.phase === "saving" || !transition.reason.trim()
                  }
                >
                  {transition.phase === "saving"
                    ? "Saving…"
                    : transitionNotABug
                      ? "Mark not a bug"
                      : "Move bug"}
                </ArcButton>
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
              <ArcInput
                label={transitionNotABug ? "Why is this expected?" : "Reason"}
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
    </article>
  );
}

function FindingHistoryPanel({
  finding,
  state,
  request,
  act,
  refresh,
  queueMode = false,
  readOnly = false,
  workspaceOwner,
}: {
  readOnly?: boolean;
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
    <Collapsible.Root className="finding-history">
      <Collapsible.DefaultTrigger>
        Bug history and grouping
      </Collapsible.DefaultTrigger>
      <Collapsible.DefaultPanel className="options-panel">
        {finding.duplicateOf ? (
          <p>
            This observation belongs to{" "}
            <Link href={findingHref(finding.duplicateOf)}>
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
                    <Link href={findingHref(item.id)}>{item.title}</Link>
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
                <Link href={findingHref(item.id)}>{item.title}</Link>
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
        {!readOnly &&
        (state.bounded || choices.length || finding.duplicateOf) ? (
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
              <ArcSelect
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
            <ArcInput
              aria-label="Grouping reason"
              placeholder="Reason for this change"
              required
              maxLength={2000}
              value={reason}
              onValueChange={setReason}
            />
            <ArcButton type="submit" disabled={!target || !reason.trim()}>
              Save grouping
            </ArcButton>
          </form>
        ) : null}
      </Collapsible.DefaultPanel>
    </Collapsible.Root>
  );
}

/** Who handles a finding and how soon. Read-only without `update`. */
function FindingDetails({
  finding,
  members,
  update,
  error,
  close,
}: {
  finding: Finding & {
    priority?: string;
    assigneeId?: string | null;
    tags?: string[];
  };
  members: Record<string, string>;
  update?: (body: unknown) => Promise<boolean>;
  error: string;
  close: () => void;
}) {
  const priority = finding.priority || "normal";
  return (
    <Dialog.Root open onOpenChange={(open) => !open && close()}>
      <DialogFrame
        id="finding-details"
        title="Priority, assignee and tags"
        onClose={close}
      >
        {update ? (
          <div className="finding-inbox-fields">
            <ArcSelect
              label="Priority"
              value={priority}
              items={priorityLabels}
              onValueChange={(value) =>
                void update({ priority: String(value) })
              }
            />
            <ArcSelect
              label="Assignee"
              value={finding.assigneeId || ""}
              items={{ "": "Unassigned", ...members }}
              onValueChange={(value) =>
                void update({ assigneeId: String(value || "") || null })
              }
            />
            <FindingTagsField
              tags={finding.tags || []}
              save={(tags) => update({ tags })}
            />
          </div>
        ) : (
          <dl className="fix-facts">
            <dt>Priority</dt>
            <dd>{priorityLabels[priority] || priority}</dd>
            <dt>Assignee</dt>
            <dd>
              {finding.assigneeId
                ? members[finding.assigneeId] || finding.assigneeId
                : "Unassigned"}
            </dd>
            <dt>Tags</dt>
            <dd>
              {finding.tags?.length ? (
                <FindingTagList tags={finding.tags} />
              ) : (
                "None"
              )}
            </dd>
          </dl>
        )}
        {error ? (
          <p className="error-text" role="alert">
            {error}
          </p>
        ) : null}
      </DialogFrame>
    </Dialog.Root>
  );
}

const priorityLabels: Record<string, string> = {
  urgent: "Urgent",
  high: "High",
  normal: "Normal",
  low: "Low",
};

/** What Lux can check about a finding, as rows of its menu. */
function FindingChecks({
  finding,
  state,
  request,
  act,
  verify,
}: {
  finding: Finding;
  state: State;
  request: RequestFn;
  act: (action: () => Promise<void>) => Promise<void>;
  verify: () => void;
}) {
  const regression = state.agents.find(
    (agent) =>
      (agent.nativeRegression || agent.regression)?.findingId === finding.id,
  );
  const latest = state.runs.find((run) => run.id === finding.fixRunId);
  const active = Boolean(latest && !terminalRun(latest.state));
  return (
    <>
      <Menu.Separator />
      <Menu.Item icon={<VerifyFixIcon />} disabled={active} onClick={verify}>
        Verify
      </Menu.Item>
      {regression ? (
        <Menu.Item
          icon={<AgentIcon />}
          onClick={() => navigate(`agent/${regression.id}`)}
        >
          Open regression test
        </Menu.Item>
      ) : (
        <Menu.Item
          icon={<AgentIcon />}
          disabled={active}
          onClick={() =>
            void act(async () => {
              const agent = await request<Agent>(
                `/api/findings/${finding.id}/regression`,
                "POST",
                {},
              );
              navigate(`agent/${agent.id}`);
            })
          }
        >
          Save as regression test
        </Menu.Item>
      )}
      {finding.fixRunId ? (
        <Menu.Item
          icon={<CheckIcon />}
          onClick={() => navigate(`run/${finding.fixRunId}`)}
        >
          Latest verification
        </Menu.Item>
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
  const [benchmark, setBenchmark] = useState<BenchmarkMark>();
  const admin = state.benchmarkAdmin;
  const canRun = allowed(state, "run");
  const canEdit = allowed(state, "write");
  const [showContinue, setShowContinue] = useState(false);
  const [selectedFindingId, setSelectedFindingId] = useState(
    () => runEntry().runFinding ?? props.returnFindingId ?? "",
  );
  useEffect(() => {
    const restore = () => {
      // A link to the full report also fires popstate. Leave the selected row
      // in place until workspace navigation has saved the return position.
      const next = routeFromLocation(window.location);
      if (next.name === "run" && next.id === run.id)
        setSelectedFindingId(runEntry().runFinding ?? "");
    };
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, [run.id]);
  const [disclosures, setDisclosures] = useState<Record<string, boolean>>(
    props.returnDisclosures || {},
  );
  const setDisclosure = (name: string, open: boolean) =>
    setDisclosures((current) => ({ ...current, [name]: open }));
  const terminal = runFinished(run);
  const showBudgetRecovery =
    (!!run.budgetPause &&
      (run.state === "paused" ||
        Date.parse(run.budgetPause.expiresAt) <= Date.now())) ||
    (!!run.budgetCents &&
      ["queued", "running", "verifying", "pausing"].includes(run.state));
  // Bugs seen again count as found: they still happen on the site.
  const foundCount = detail.findings.filter(
    (finding) => isBug(finding) || finding.status === "duplicate",
  ).length;
  const uncheckedCount = detail.findings.filter(isUnchecked).length;
  const outcome =
    run.fixCheck || run.nativeCheck
      ? run.snapshot.agent.regression
        ? `Regression ${regressionOutcome(run)}`
        : run.fixResult?.status === "fixed"
          ? projectRepository(run.snapshot.project)
            ? "Bug gone from the code"
            : "Not reproduced"
          : run.fixResult?.status === "still_failing"
            ? projectRepository(run.snapshot.project)
              ? "Bug still in the code"
              : "Bug still reproduces"
            : run.state === "failed"
              ? "Verification inconclusive"
              : run.state === "blocked"
                ? "Verification inconclusive"
                : run.state === "paused"
                  ? "Verification paused"
                  : terminalRun(run.state)
                    ? "Verification inconclusive"
                    : "Verifying the finding"
      : foundCount
        ? `${foundCount} ${foundCount === 1 ? "bug" : "bugs"} found${uncheckedCount ? `, ${uncheckedCount} not checked` : ""}`
        : run.state === "completed" && uncheckedCount
          ? `${uncheckedCount} ${uncheckedCount === 1 ? "report" : "reports"} not checked`
          : run.state === "completed"
            ? "No bugs found"
            : run.state === "failed"
              ? "Run failed"
              : run.state === "blocked"
                ? "Run blocked"
                : run.state === "stopped"
                  ? "Run stopped"
                  : run.state === "queued"
                    ? "Waiting to start"
                    : run.state === "paused"
                      ? "Run paused"
                      : "Looking for bugs";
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
      {admin && benchmark && (
        <MarkBenchmark
          initial={benchmark}
          detail={detail}
          admin={admin}
          close={() => setBenchmark(undefined)}
        />
      )}
      <div className="run-metadata">
        <span>
          {projectRepository(run.snapshot.project) ??
            run.snapshot.project.origin}
        </span>
        <time dateTime={run.createdAt}>{date(run.createdAt)}</time>
        {run.completedAt ? (
          <span>{runElapsed(run.createdAt, run.completedAt)}</span>
        ) : null}
        {!showBudgetRecovery ? (
          detail.cost ? (
            <RunCostSummary cost={detail.cost} final={terminalRun(run.state)} />
          ) : (
            <span>
              {run.snapshot.agent.mode === "vanilla"
                ? `$${(run.snapshot.agent.maxCostCents / 100).toFixed(2)} projected cost limit`
                : "Cost unavailable"}
            </span>
          )
        ) : null}
      </div>
      {!showBudgetRecovery &&
      (run.state !== "completed" ||
        !foundCount ||
        run.fixCheck ||
        run.nativeCheck ||
        uncheckedCount) ? (
        <h2 className="run-outcome">{outcome}</h2>
      ) : null}
      {props.runActions &&
        createPortal(
          <div className="actions">
            {canRun &&
            (["completed", "failed"].includes(run.state) ||
              (run.state === "blocked" && terminal)) &&
            !run.fixCheck &&
            !run.nativeCheck &&
            // Run again would test production, not this preview.
            !run.pullRequest &&
            state.agents.some((agent) => agent.id === run.agentId) ? (
              <>
                <RunButton
                  quiet
                  agentId={run.agentId}
                  progress={startProgress}
                  onClick={() => start(run.agentId)}
                >
                  Run again
                </RunButton>
              </>
            ) : null}
            {canRun &&
            ["stopped", "blocked"].includes(run.state) &&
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
              <p className="hint">
                {canRun
                  ? "Evidence expired. Start a new run."
                  : "Evidence expired."}
              </p>
            ) : null}
            {canRun && canPause && !showBudgetRecovery ? (
              <PauseButton onClick={() => void control("pause")} />
            ) : null}
            {canRun && canResume && !run.budgetPause ? (
              <Button
                variant="secondary"
                disabled={Boolean(resumeBlocker)}
                onClick={() => void control("resume")}
              >
                Resume
              </Button>
            ) : null}
            {canRun &&
            !terminal &&
            !["stopping", "cleaning"].includes(run.state) ? (
              <Button
                variant="secondary"
                icon={<StopIcon />}
                onClick={() => void control("stop")}
              >
                Stop and clean up
              </Button>
            ) : null}
            <DropdownMenu>
              <ControlTooltip label="More" portal placement="below">
                <DropdownMenu.Trigger
                  render={
                    <Button
                      variant="ghost"
                      shape="square"
                      icon={<MoreIcon />}
                      aria-label="More"
                    />
                  }
                />
              </ControlTooltip>
              <DropdownMenu.Content align="end">
                {canEdit &&
                canRun &&
                ["completed", "failed"].includes(run.state) &&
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
                <DropdownMenu.Item
                  href={workspaceApi(`/api/runs/${run.id}/export`)}
                >
                  Export
                </DropdownMenu.Item>

                {admin &&
                  terminal &&
                  run.investigation &&
                  !run.investigation.private &&
                  !run.snapshot.project.privateRepository &&
                  !run.pullRequest &&
                  !run.nativeCheck &&
                  !run.fixCheck &&
                  !run.repair && (
                    <DropdownMenu.Item
                      onClick={() =>
                        void act(async () => {
                          setBenchmark(
                            await adminRequest(
                              admin.owner,
                              admin.csrf,
                            )<BenchmarkMark>(
                              `/api/operator/benchmarks/${run.id}`,
                            ),
                          );
                        })
                      }
                    >
                      Mark as benchmark
                    </DropdownMenu.Item>
                  )}
                {canRun &&
                detail.worker?.state === "retired" &&
                run.state === "blocked" ? (
                  <DropdownMenu.Item onClick={() => void control("close")}>
                    Close after manual review
                  </DropdownMenu.Item>
                ) : null}
              </DropdownMenu.Content>
            </DropdownMenu>
          </div>,
          props.runActions,
        )}
      {showContinue ? (
        <DeferredContent
          title="Continue with more allowance"
          close={() => setShowContinue(false)}
        >
          <ContinueRunDialog
            key={run.id}
            run={run}
            cost={detail.cost}
            remainingCents={state.usage?.remainingCents}
            request={request}
            close={() => setShowContinue(false)}
            done={refresh}
          />
        </DeferredContent>
      ) : null}
      {(!showBudgetRecovery && run.error) ||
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
              "This run needs attention before it can continue."}
          </p>
          {resumeBlocker && resumeBlocker !== run.error ? (
            <p>{resumeBlocker}</p>
          ) : null}
          {canEdit && state.agents.some((agent) => agent.id === run.agentId) ? (
            <div className="actions">
              <Button
                variant="secondary"
                onClick={() => openEditor({ type: "agent", id: run.agentId })}
              >
                Review agent settings
              </Button>
            </div>
          ) : null}
        </section>
      ) : null}
      {detail.resources.length ||
      (detail.worker &&
        (terminalRun(run.state) || cleanupNeedsAttention(detail))) ||
      ["stopping", "cleaning"].includes(run.state) ? (
        <RunCleanup
          detail={detail}
          open={disclosures.cleanup}
          onOpenChange={(open) => setDisclosure("cleanup", open)}
        />
      ) : null}
      {run.pullRequest ? (
        <p className="hint">
          {run.nativeCheck ? "Checks a bug on" : "Tests"}{" "}
          <a
            className="pull-request-link"
            href={run.pullRequest.url}
            target="_blank"
            rel="noopener noreferrer"
          >
            pull request #{run.pullRequest.number}
          </a>{" "}
          at commit {run.pullRequest.sha.slice(0, 7)}.{" "}
          <a className="pull-request-link" href={`#check/${run.id}`}>
            Open test
          </a>
        </p>
      ) : run.deployment ? (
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
      {showBudgetRecovery ? (
        <RunBudgetRecovery
          readOnly={!canRun}
          run={run}
          cost={detail.cost}
          request={request}
          refresh={() => refresh()}
          control={control}
          startNew={() => start(run.agentId)}
        />
      ) : null}
      <div className="run-layout">
        <div>
          <Tabs
            variant="underline"
            tabs={[
              {
                value: "overview",
                label: (
                  <>
                    Findings{" "}
                    <span aria-hidden="true" className="run-count">
                      <Readout value={foundCount + uncheckedCount} />
                    </span>
                  </>
                ),
              },
              { value: "activity", label: "Activity" },
              { value: "logs", label: "Logs" },
              { value: "details", label: "Details" },
            ]}
            value={["trace", "evidence"].includes(runTab) ? "activity" : runTab}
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
          <GeneratedFiles
            key={detail.run.id}
            evidence={detail.evidence}
            request={request}
          />
          <div className="tab-panel">
            {runTab === "trace" ? (
              <DeferredContent>
                <TraceView detail={detail} request={request} />
              </DeferredContent>
            ) : null}
            {runTab === "overview" ? (
              <RunOverview
                readOnly={!allowed(state, "write")}
                notify={notify}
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
            {runTab === "logs" ? (
              detail.evidenceExpired ? (
                <p className="hint">Evidence expired.</p>
              ) : (
                <RunLogs
                  key={run.id}
                  embedded
                  runId={run.id}
                  revision={detail.revision}
                  request={request}
                  notify={notify}
                />
              )
            ) : null}
            {runTab === "details" ? <RunDetails detail={detail} /> : null}
          </div>
          {canRun &&
          !run.fixCheck &&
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

function runElapsed(start: string, end: string) {
  const seconds = Math.max(
    0,
    Math.floor((Date.parse(end) - Date.parse(start)) / 1000),
  );
  return seconds < 60
    ? `${seconds}s`
    : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function RunCostSummary({ cost, final }: { cost: CostReport; final: boolean }) {
  const settled = Boolean(cost.prepaid?.settledAt);
  const unknown =
    !settled && (cost.meteringUnknown || cost.status === "incomplete");
  const amount = settled
    ? dollars(cost.prepaid!.chargedMicros || 0)
    : dollars(cost.totalEstimatedMicros);
  const pending = final && !unknown && !settled && cost.status === "pending";
  const label = unknown
    ? "Cost unknown"
    : `${settled ? "Charged" : "Estimated cost"} ${amount}`;
  const spent = settled
    ? cost.prepaid!.chargedMicros || 0
    : cost.totalEstimatedMicros;
  const name = settled ? "Charged" : "Estimated cost";
  const metered = !unknown && !!cost.budgetMicros;
  const notes = [
    ...(settled
      ? ["Paid from prepaid credits."]
      : !unknown && cost.status === "pending"
        ? ["Run or billing data is still pending."]
        : []),
    ...cost.unknown.filter(
      (item) => !/^(Provider bills|Model prices) /.test(item),
    ),
  ];
  return (
    <Popover preview>
      <Popover.Trigger className="run-cost-trigger">
        {label}
        {pending ? " (Billing pending)" : ""} <InfoIcon size={16} />
      </Popover.Trigger>
      <Popover.Content label="Run cost" title="Run cost">
        <div className="run-cost">
          {metered ? (
            <SpendMeter
              className="run-cost-meter"
              label={name}
              value={`${exactDollars(spent)} of ${dollars(cost.budgetMicros!)} limit`}
              spent={spent}
              limit={cost.budgetMicros!}
            />
          ) : null}
          <dl className="run-cost-facts">
            {metered ? null : (
              <CostFact
                label={name}
                value={unknown ? "Unknown" : exactDollars(spent)}
              />
            )}
            {!metered && cost.budgetMicros !== null ? (
              <CostFact
                label="Projected cost limit"
                value={dollars(cost.budgetMicros)}
              />
            ) : null}
            <CostFact
              label={
                cost.model.payer === "lux"
                  ? "Model use, paid by Lux"
                  : cost.markupPercent
                    ? `Model use, including ${cost.markupPercent}% markup`
                    : "OpenAI, paid by you"
              }
              value={exactDollars(cost.model.estimatedMicros)}
            />
            {cost.externalWorker ? null : (
              <CostFact
                label={`Worker, paid by ${cost.worker.payer === "customer" ? "you" : "Lux"}`}
                value={exactDollars(cost.worker.estimatedMicros)}
              />
            )}
            {cost.sandbox?.estimatedMicros ? (
              <CostFact
                label={`Hosted sandbox, paid by ${cost.sandbox.payer === "lux" ? "Lux" : "you"}`}
                value={exactDollars(cost.sandbox.estimatedMicros)}
              />
            ) : null}
          </dl>
          {cost.externalWorker ? (
            <p className="hint">Customer host compute is billed separately.</p>
          ) : null}
          {notes.map((note) => (
            <p className="hint" key={note}>
              {note}
            </p>
          ))}
        </div>
        <Popover.More>
          <dl className="run-cost-facts">
            <CostFact
              label="Input tokens"
              value={cost.tokens.input.toLocaleString()}
            />
            <CostFact
              label="Cached input tokens"
              value={cost.tokens.cachedInput.toLocaleString()}
            />
            <CostFact
              label="Output tokens"
              value={cost.tokens.output.toLocaleString()}
            />
          </dl>
        </Popover.More>
      </Popover.Content>
    </Popover>
  );
}

function CostFact({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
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
                : exactDollars(item.estimatedMicros)}{" "}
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
                : exactDollars(item.estimatedMicros)}{" "}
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
        {writtenTask(run.snapshot.agent.task, run.snapshot.project) ? (
          <>
            <h3>Task</h3>
            <p>{run.snapshot.agent.task}</p>
          </>
        ) : null}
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
                  ["Actions used", String(run.actions)],
                  ["Time limit", runDuration(runLimits(run).minutes)],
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
            [
              "Model",
              run.model === "gemini-4-carbon"
                ? MODELS["gemini-4-carbon"].name
                : run.model || "Not recorded",
            ],
            ...(run.providerKeyName
              ? [["Billing account", run.providerKeyName] as [string, string]]
              : []),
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
            ...(run.cleanPasses === undefined
              ? []
              : [
                  ["Clean passes", String(run.cleanPasses)] as [string, string],
                ]),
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
  readOnly,
  notify,
  detail,
  request,
  selectedFindingId,
  selectFinding,
  disclosures,
  setDisclosure,
}: {
  readOnly: boolean;
  detail: Detail;
  request: RequestFn;
  notify: (message: string) => void;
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
          {run.nativeCheck?.expected ||
            assertionSentence(run.fixCheck!.assertion)}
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
          <Readout value={run.fixIndex || 0} /> /{" "}
          <Readout value={run.fixCheck.steps.length} /> saved actions completed.
        </p>
        <h3>Assertion result</h3>
        <Facts
          items={[
            ["Field", ASSERTION_FIELDS[run.fixCheck.assertion.field]],
            ["Check", ASSERTION_OPERATORS[run.fixCheck.assertion.operator]],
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
  const reports = findings.filter(
    (finding) =>
      isBug(finding) || isUnchecked(finding) || finding.status === "duplicate",
  );
  return (
    <div className="run-overview">
      {run.stopReason &&
      (["failed", "blocked"].includes(run.state) || !reports.length) ? (
        <p className="run-conclusion">{run.stopReason}</p>
      ) : null}
      {run.state === "failed" && !findings.length ? (
        <p className="hint">
          No findings. This run failed before it reported anything.
        </p>
      ) : null}
      {reports.length ? (
        <RunFindings
          findings={reports}
          selectedId={selectedFindingId}
          select={selectFinding}
        >
          {(finding) => (
            <FindingReport
              key={finding.id}
              finding={finding}
              detail={detail}
              request={request}
              notify={notify}
              multiple={reports.length > 1}
              readOnly={readOnly}
            />
          )}
        </RunFindings>
      ) : null}
      {run.previewReport ? (
        <CheckTests
          tested={run.previewReport.tested}
          notTested={run.previewReport.notTested}
        />
      ) : null}
      {!terminalRun(run.state) ? <RunProgress detail={detail} /> : null}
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
  // A finding shown as last read is read again. Until someone changes the
  // selection it follows the finding, so saving never restores an old one.
  // Counts changes, so one made while a save is under way is not lost.
  const edits = useRef(0);
  const saved = JSON.stringify(finding.reportAttachments ?? []);
  useEffect(() => {
    if (!edits.current) setAttachments(JSON.parse(saved));
  }, [saved]);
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
  ) => {
    edits.current++;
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
  };
  const save = async () => {
    setStatus("");
    try {
      const sent = edits.current;
      await request(`/api/findings/${finding.id}/attachments`, "PUT", {
        attachments,
      });
      if (edits.current === sent) edits.current = 0;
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
                  href={workspaceApi(`/api/evidence/${item.id}/screenshot`)}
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
          <ArcButton variant="secondary" onClick={() => void save()}>
            Save attachments
          </ArcButton>
          <span role="status">{status}</span>
        </div>
      </Collapsible.DefaultPanel>
    </Collapsible.Root>
  );
}

// Older runs and local workers save some bugs as confirmed. Both are bugs.
const isBug = (finding: Pick<Finding, "status">) =>
  ["confirmed", "suspected"].includes(finding.status);
// A local worker's report that its verifier hasn't settled.
const isUnchecked = (finding: Pick<Finding, "status">) =>
  ["candidate", "unresolved"].includes(finding.status);

function FindingReport({
  finding,
  detail,
  request,
  notify,
  multiple,
  readOnly,
}: {
  finding: Finding;
  detail: Detail;
  request: RequestFn;
  notify: (message: string) => void;
  multiple: boolean;
  readOnly: boolean;
}) {
  const report = (
    <Link className="finding-review-link" href={findingHref(finding.id)}>
      {multiple ? "Open full report" : "Review report"}
    </Link>
  );
  return (
    <article className="finding-report" data-finding-id={finding.id}>
      <header className="finding-report-heading">
        <div className="run-report-title">
          <h3>
            {multiple ? (
              finding.title
            ) : (
              <Link href={findingHref(finding.id)}>{finding.title}</Link>
            )}
          </h3>
          <ControlTooltip label="Copy report" portal placement="below">
            <Button
              variant="ghost"
              shape="square"
              icon={<CopyIcon />}
              aria-label="Copy report"
              onClick={() => void copyFindingReport(finding, notify)}
            />
          </ControlTooltip>
        </div>
        <div className="finding-report-meta">
          <RunSeverity level={finding.severity} />
          {finding.status === "duplicate" ? (
            <StatusBadge value={finding.regressionOf ? "reopened" : "known"} />
          ) : isUnchecked(finding) ? (
            "Not checked"
          ) : (
            <FindingCheck finding={finding} />
          )}
          <FindingResolutionBadge finding={finding} />
        </div>
      </header>
      <FindingContent
        request={request}
        finding={finding}
        evidence={detail.evidence}
        evidenceExpired={detail.evidenceExpired}
      />
      <div className="finding-report-actions">
        {/* A viewer may have no issue here, so their link comes first and stays put. */}
        {readOnly ? report : null}
        {finding.status === "suspected" ? (
          <DeferredContent
            placeholder={
              <Pending inline label="Loading Linear">
                <PlaceholderButton width={132} />
              </Pending>
            }
          >
            <LinearFindingAction
              finding={finding}
              request={request}
              readOnly={readOnly}
              onResumeHandled={() => {}}
            />
          </DeferredContent>
        ) : null}
        {readOnly ? null : report}
      </div>
    </article>
  );
}

// The page the agent saw last, beside its most recent steps. Only saved
// events and screenshots are shown; nothing is simulated.
const RECENT_STEPS = 6;
function RunProgress({ detail }: { detail: Detail }) {
  const events = detail.events.slice(-RECENT_STEPS);
  const earlier = detail.events.length - events.length;
  const active =
    !terminalRun(detail.run.state) && detail.run.state !== "paused";
  const shot = detail.evidence
    .filter(
      (item) =>
        item.observation.hasScreenshot || Boolean(item.observation.screenshot),
    )
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .at(-1);
  const shotUrl =
    typeof shot?.observation.url === "string" ? shot.observation.url : "";
  return (
    <section
      className={`run-progress${shot ? " run-progress-with-page" : ""}`}
      aria-label="Latest activity"
    >
      {shot ? (
        <a
          className="run-progress-page"
          href={workspaceApi(`/api/evidence/${shot.id}/screenshot`)}
          target="_blank"
          rel="noopener"
          aria-label="Open the latest screenshot"
        >
          <span className="run-progress-address">
            {shotUrl ? shotUrl.replace(/^https?:\/\//, "") : "Latest page"}
          </span>
          <img
            key={shot.id}
            src={workspaceApi(`/api/evidence/${shot.id}/screenshot`)}
            alt="The page the agent saw last"
          />
        </a>
      ) : null}
      <div className="run-progress-steps">
        <h3>Steps</h3>
        {events.length ? (
          <ol aria-live="polite">
            {earlier ? (
              <li className="run-progress-earlier">
                <span>
                  {earlier} earlier {earlier === 1 ? "step" : "steps"} in
                  Activity
                </span>
              </li>
            ) : null}
            {events.map((event, index) => {
              const current = active && index === events.length - 1;
              return (
                <li
                  key={event.id}
                  className={current ? "current" : undefined}
                  aria-current={current ? "step" : undefined}
                >
                  <span className="run-progress-mark" aria-hidden="true">
                    {current ? <Loader size="sm" /> : null}
                  </span>
                  <span>
                    {event.message === "coverage completed."
                      ? "Test plan updated (legacy event)."
                      : event.message}
                  </span>
                  <time dateTime={event.createdAt}>
                    {new Date(event.createdAt).toLocaleTimeString([], {
                      hour: "numeric",
                      minute: "2-digit",
                    })}
                  </time>
                </li>
              );
            })}
          </ol>
        ) : (
          <p>
            {detail.run.state === "queued"
              ? "Waiting for the agent to start."
              : "No activity recorded yet."}
          </p>
        )}
      </div>
    </section>
  );
}

// The run Timeline: saved events in the order they happened, under the
// phase they ran in. Consecutive routine browser and network actions fold
// into one row with the pages they captured. While the run is active the
// newest row is the step in progress. Nothing is simulated.
const ACTIVITY_PHASES = {
  explore: "Explore",
  verify: "Verify",
  cleanup: "Cleanup",
} as const;
type ActivityPhase = keyof typeof ACTIVITY_PHASES;
const RESULT_TOTALS = [
  ["passed", "passed"],
  ["bug", "found a bug"],
  ["blocked", "blocked"],
  ["planned", "planned"],
] as const;
const GROUP_SCREENSHOTS = 5;

function routineActivity(event: Activity) {
  return (
    event.details?.outcome !== "failed" &&
    (event.details?.tool === "browser" ||
      event.details?.tool === "http_request" ||
      event.message.startsWith("Browser action ("))
  );
}

// The mark beside a row. The row's words already state the result.
function activityTone(event: Activity) {
  const details = event.details;
  if (!details) return "neutral";
  if (details.outcome === "failed") return "failed";
  if (details.coverageStatus) return details.coverageStatus;
  if (details.tool === "report_blocker") return "blocked";
  if (details.tool === "candidate" || details.tool === "report_finding")
    return "suspected";
  if (
    details.tool === "verdict" &&
    event.message.startsWith("Finding confirmed")
  )
    return "bug";
  return "neutral";
}

function activityTime(value: string) {
  return new Date(value).toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
  });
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
  for (const event of detail.events) {
    const previous = groups.at(-1);
    if (
      routineActivity(event) &&
      previous?.length &&
      routineActivity(previous[0]!)
    )
      previous.push(event);
    else groups.push([event]);
  }
  const active =
    !terminalRun(detail.run.state) && detail.run.state !== "paused";
  let phase: ActivityPhase | undefined;
  const items = groups.flatMap((group, index) => {
    const next = group[0]!.details?.phase ?? phase ?? "explore";
    const heading = next !== phase;
    phase = next;
    const current = active && index === groups.length - 1;
    return [
      ...(heading
        ? [
            <li key={`phase-${group[0]!.id}`} className="activity-log-phase">
              <h3>{ACTIVITY_PHASES[next]}</h3>
            </li>,
          ]
        : []),
      <li
        key={group[0]!.id}
        className="activity-log-row"
        data-activity-row=""
        data-tone={group.length > 1 ? "neutral" : activityTone(group[0]!)}
        data-current={current ? "" : undefined}
        aria-current={current ? "step" : undefined}
      >
        <span className="activity-log-mark" aria-hidden="true" />
        <div className="activity-log-body">
          {group.length > 1 ? (
            <ActivityGroup group={group} detail={detail} request={request} />
          ) : (
            <>
              <p>
                {group[0]!.message === "coverage completed."
                  ? "Test plan updated (legacy event)."
                  : group[0]!.message}
              </p>
              <ActivityDetails
                event={group[0]!}
                detail={detail}
                request={request}
              />
            </>
          )}
        </div>
        <time dateTime={group[0]!.createdAt}>
          {activityTime(group[0]!.createdAt)}
        </time>
      </li>,
    ];
  });
  return (
    <section className="activity-log" aria-label="Run activity">
      {detail.coverage.length ? (
        <ul className="activity-log-totals" aria-label="Test plan results">
          {RESULT_TOTALS.map(([status, label]) => (
            <li key={status} data-status={status}>
              <span>
                {
                  detail.coverage.filter((check) => check.status === status)
                    .length
                }
              </span>{" "}
              {label}
            </li>
          ))}
        </ul>
      ) : null}
      <LayerCard className="activity-log-card">
        <ol aria-live="polite">{items}</ol>
      </LayerCard>
    </section>
  );
}

function ActivityGroup({
  group,
  detail,
  request,
}: {
  group: Activity[];
  detail: Detail;
  request: RequestFn;
}) {
  const ids = new Set(
    group.flatMap((event) => event.details?.evidenceIds ?? []),
  );
  const shots = detail.evidence
    .filter(
      (item) =>
        ids.has(item.id) &&
        (item.observation.hasScreenshot ||
          Boolean(item.observation.screenshot)),
    )
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .slice(-GROUP_SCREENSHOTS);
  return (
    <Collapsible.Root className="activity-log-group">
      <Collapsible.DefaultTrigger>
        {group.length} browser and network actions
      </Collapsible.DefaultTrigger>
      {shots.length ? (
        <div className="activity-log-shots">
          {shots.map((shot) => {
            let page = "a page";
            try {
              page = new URL(String(shot.observation.url)).pathname;
            } catch {
              /* Some screenshots have no page URL. */
            }
            return (
              <a
                key={shot.id}
                href={workspaceApi(`/api/evidence/${shot.id}/screenshot`)}
                target="_blank"
                rel="noopener"
                aria-label={`Open screenshot of ${page}`}
              >
                <img
                  src={workspaceApi(`/api/evidence/${shot.id}/screenshot`)}
                  alt=""
                  loading="lazy"
                />
              </a>
            );
          })}
        </div>
      ) : null}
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
      <time dateTime={event.createdAt}>{activityTime(event.createdAt)}</time>
      <div className="event-content">
        <span>
          {event.message === "coverage completed."
            ? "Test plan updated (legacy event)."
            : event.message}
        </span>
        <ActivityDetails event={event} detail={detail} request={request} />
      </div>
    </div>
  );
}

function ActivityDetails({
  event,
  detail,
  request,
}: {
  event: Activity;
  detail: Detail;
  request: RequestFn;
}) {
  if (!event.details)
    return event.message === "coverage completed." ? (
      <p className="hint">
        This entry records a successful tool call, not a passed test. Details
        were not saved.
      </p>
    ) : null;
  const details = event.details;
  return (
    <Collapsible.Root>
      <Collapsible.DefaultTrigger>
        {details.evidenceIds.length ? "View evidence" : "Details"}
      </Collapsible.DefaultTrigger>
      <Collapsible.DefaultPanel className="event-details">
        {details.description ? <p>{details.description}</p> : null}
        {details.coverageStatus ? (
          <p>
            Status at this time: <StatusBadge value={details.coverageStatus} />
          </p>
        ) : null}
        {details.coverageStatus === "planned" ? (
          <p>This is a planned check, not a completed test.</p>
        ) : null}
        {details.evidenceIds.length ? (
          <EvidenceList
            evidence={detail.evidence.filter((item) =>
              details.evidenceIds.includes(item.id),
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
            <pre>{JSON.stringify(details, null, 2)}</pre>
          </Collapsible.DefaultPanel>
        </Collapsible.Root>
      </Collapsible.DefaultPanel>
    </Collapsible.Root>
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
        <FilterTabs
          variant="segmented"
          label="Evidence type"
          value={filter}
          options={[
            ["linked", "Linked to findings"],
            ["browser", "Browser actions"],
            ["network", "Network"],
            ["all", "All records"],
          ]}
          onChange={setCurrentFilter}
        />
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
        <Readout value={records.length} />{" "}
        {records.length === 1 ? "record" : "records"}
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
  const facts = describeEvidence(loaded || evidence);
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
            <EvidenceBody loaded={loaded} />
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

function findingReturn(origin?: Route) {
  if (origin?.name === "run")
    return { href: `#run/${origin.id}`, label: "Run" };
  if (origin?.name === "agent")
    return { href: `#agent/${origin.id}`, label: "Agent" };
  if (origin?.name === "runs") return { href: "#runs", label: "Runs" };
  if (origin?.name === "search")
    return { href: lastSearchHref(), label: "Search" };
  // The list as it was left, after a reload too.
  return {
    href: findingListHref(),
    label: "Findings",
    previous: origin?.name === "findings",
  };
}

function BackLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Link className="back" href={href}>
      <PreviousIcon /> {children}
    </Link>
  );
}
